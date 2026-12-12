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
    ACTIVITY_STATUS_OK, ACTIVITY_STATUS_TIMEOUT, TARGET_KIND_GATEWAY, TARGET_KIND_MCP_SERVER,
};
use crate::services::audit::{self, NewActivityLog};
use crate::services::policy::{self, PolicyInput};
use crate::services::upstream_mcp::{self, UpstreamMcpError};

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
    pub machine_is_enabled: bool,
}

impl GatewayContext {
    pub fn policy_input(&self) -> PolicyInput {
        PolicyInput {
            user_id: self.user_id,
            machine_id: self.machine_id,
            project_id: self.project_id,
            agent_slug: self.agent_slug.clone(),
        }
    }

    fn kill_switch_reason(&self) -> Option<&'static str> {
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
    fn build_activity(
        &self,
        mcp_method: &'static str,
        target_kind: Option<&'static str>,
        mcp_server_id: Option<u64>,
        server_slug: Option<String>,
        tool_name: Option<String>,
        status: &'static str,
        request_summary: Option<Value>,
        response_summary: Option<Value>,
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
            custom_tool_id: None,
            tool_name,
            status,
            request_summary,
            response_summary,
            console_output: None,
            duration_ms,
            client_ip: self.client_ip.clone(),
        }
    }
}

fn is_valid_exposed_tool_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 40
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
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
                "Unified remote MCP gateway managed by mcp-manager. Tools are dynamically scoped by machine, project, and agent.",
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

                    let mut parsed_tools = Vec::with_capacity(effective.len());
                    for item in effective {
                        let mut raw = item.raw_definition;
                        if let Some(obj) = raw.as_object_mut() {
                            obj.insert("name".to_owned(), Value::String(item.exposed_name.clone()));
                        }
                        if let Ok(parsed) = serde_json::from_value::<Tool>(raw) {
                            parsed_tools.push(parsed);
                        }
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
                    ACTIVITY_STATUS_OK,
                    req_summary,
                    Some(json!({ "tool_count": tool_count })),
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
                        Some(safe_logged_name),
                        ACTIVITY_STATUS_DENIED,
                        req_summary,
                        Some(json!({ "error": reason })),
                        started.elapsed().as_millis() as u64,
                    ))
                    .await;

                    return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                }

                // H2: Reject oversized or malformed tool names before touching DB policy queries.
                if !is_valid_exposed_tool_name(&raw_name) {
                    let reason = "Tool not found or invalid tool name.";
                    audit::record_activity_logged(gw.build_activity(
                        "tools/call",
                        Some(TARGET_KIND_GATEWAY),
                        None,
                        None,
                        Some(safe_logged_name),
                        ACTIVITY_STATUS_DENIED,
                        req_summary,
                        Some(json!({ "error": reason })),
                        started.elapsed().as_millis() as u64,
                    ))
                    .await;

                    return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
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
                            Some(safe_logged_name),
                            ACTIVITY_STATUS_DENIED,
                            req_summary,
                            Some(json!({ "error": reason })),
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

                let upstream_result = upstream_mcp::session_pool()
                    .call_tool(&resolved.server, &resolved.tool.upstream_name, raw_args)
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
                            Some(resolved.server.id),
                            Some(resolved.server.slug),
                            Some(safe_logged_name),
                            status,
                            req_summary,
                            Some(json!({ "is_error": is_error, "bytes": response_bytes })),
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
                            Some(resolved.server.id),
                            Some(resolved.server.slug),
                            Some(safe_logged_name),
                            status,
                            req_summary,
                            Some(json!({ "error": client_err })),
                            duration_ms,
                        ))
                        .await;

                        Ok(CallToolResult::error(vec![ContentBlock::text(client_err)]).into())
                    }
                }
            })
            .await
    }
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
