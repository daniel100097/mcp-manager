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
                let effective = policy::resolve_effective_tools(&gw.policy_input())
                    .await
                    .map_err(|err| McpError::internal_error(format!("Failed to resolve tools: {err}"), None))?;

                let mut tools = Vec::with_capacity(effective.len());
                for item in effective {
                    let mut raw = item.raw_definition;
                    if let Some(obj) = raw.as_object_mut() {
                        obj.insert("name".to_owned(), Value::String(item.exposed_name.clone()));
                    }
                    if let Ok(parsed) = serde_json::from_value::<Tool>(raw) {
                        tools.push(parsed);
                    }
                }

                let tool_count = tools.len();
                let _ = audit::record_activity(NewActivityLog {
                    user_id: gw.user_id,
                    source: ACTIVITY_SOURCE_MCP_GATEWAY,
                    machine_id: Some(gw.machine_id),
                    machine_name: Some(gw.machine_name),
                    machine_token_id: Some(gw.machine_token_id),
                    project_id: gw.project_id,
                    project_key: gw.project_key,
                    agent_slug: Some(gw.agent_slug),
                    agent_raw: gw.agent_raw,
                    mcp_method: "tools/list",
                    target_kind: Some(TARGET_KIND_GATEWAY),
                    mcp_server_id: None,
                    server_slug: None,
                    custom_tool_id: None,
                    tool_name: None,
                    status: ACTIVITY_STATUS_OK,
                    request_summary: if gw.project_key_ignored {
                        Some(json!({ "project_key_ignored": true }))
                    } else {
                        None
                    },
                    response_summary: Some(json!({ "tool_count": tool_count })),
                    console_output: None,
                    duration_ms: started.elapsed().as_millis() as u64,
                    client_ip: gw.client_ip,
                })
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
                let exposed_name = request.name.to_string();
                let raw_args = request.arguments.clone();
                let req_summary = raw_args.clone().map(Value::Object);

                // SPEC §7.1: Kill switches & bound-project conflicts fail tools/call cleanly
                // with a clear tool error logged synchronously as `denied`.
                if let Some(reason) = gw.kill_switch_reason() {
                    let _ = audit::record_activity(NewActivityLog {
                        user_id: gw.user_id,
                        source: ACTIVITY_SOURCE_MCP_GATEWAY,
                        machine_id: Some(gw.machine_id),
                        machine_name: Some(gw.machine_name),
                        machine_token_id: Some(gw.machine_token_id),
                        project_id: gw.project_id,
                        project_key: gw.project_key,
                        agent_slug: Some(gw.agent_slug),
                        agent_raw: gw.agent_raw,
                        mcp_method: "tools/call",
                        target_kind: Some(TARGET_KIND_GATEWAY),
                        mcp_server_id: None,
                        server_slug: None,
                        custom_tool_id: None,
                        tool_name: Some(exposed_name),
                        status: ACTIVITY_STATUS_DENIED,
                        request_summary: req_summary,
                        response_summary: Some(json!({ "error": reason })),
                        console_output: None,
                        duration_ms: started.elapsed().as_millis() as u64,
                        client_ip: gw.client_ip,
                    })
                    .await;

                    return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                }

                let resolved = match policy::authorize_tool_call(&gw.policy_input(), &exposed_name).await {
                    Ok(Ok(r)) => r,
                    Ok(Err(denial)) => {
                        let reason = denial.message();
                        let _ = audit::record_activity(NewActivityLog {
                            user_id: gw.user_id,
                            source: ACTIVITY_SOURCE_MCP_GATEWAY,
                            machine_id: Some(gw.machine_id),
                            machine_name: Some(gw.machine_name),
                            machine_token_id: Some(gw.machine_token_id),
                            project_id: gw.project_id,
                            project_key: gw.project_key,
                            agent_slug: Some(gw.agent_slug),
                            agent_raw: gw.agent_raw,
                            mcp_method: "tools/call",
                            target_kind: Some(TARGET_KIND_GATEWAY),
                            mcp_server_id: None,
                            server_slug: None,
                            custom_tool_id: None,
                            tool_name: Some(exposed_name),
                            status: ACTIVITY_STATUS_DENIED,
                            request_summary: req_summary,
                            response_summary: Some(json!({ "error": reason })),
                            console_output: None,
                            duration_ms: started.elapsed().as_millis() as u64,
                            client_ip: gw.client_ip,
                        })
                        .await;

                        return Ok(CallToolResult::error(vec![ContentBlock::text(reason)]).into());
                    }
                    Err(err) => {
                        return Err(McpError::internal_error(
                            format!("Policy evaluation error: {err}"),
                            None,
                        ));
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

                        let _ = audit::record_activity(NewActivityLog {
                            user_id: gw.user_id,
                            source: ACTIVITY_SOURCE_MCP_GATEWAY,
                            machine_id: Some(gw.machine_id),
                            machine_name: Some(gw.machine_name),
                            machine_token_id: Some(gw.machine_token_id),
                            project_id: gw.project_id,
                            project_key: gw.project_key,
                            agent_slug: Some(gw.agent_slug),
                            agent_raw: gw.agent_raw,
                            mcp_method: "tools/call",
                            target_kind: Some(TARGET_KIND_MCP_SERVER),
                            mcp_server_id: Some(resolved.server.id),
                            server_slug: Some(resolved.server.slug),
                            custom_tool_id: None,
                            tool_name: Some(exposed_name),
                            status,
                            request_summary: req_summary,
                            response_summary: Some(json!({
                                "is_error": is_error,
                                "bytes": response_bytes,
                            })),
                            console_output: None,
                            duration_ms,
                            client_ip: gw.client_ip,
                        })
                        .await;

                        Ok(result.into())
                    }
                    Err(err) => {
                        let status = match &err {
                            UpstreamMcpError::Timeout(_) => ACTIVITY_STATUS_TIMEOUT,
                            UpstreamMcpError::AuthRequired(_) => ACTIVITY_STATUS_AUTH_ERROR,
                            _ => ACTIVITY_STATUS_ERROR,
                        };
                        let err_text = err.to_string();

                        let _ = audit::record_activity(NewActivityLog {
                            user_id: gw.user_id,
                            source: ACTIVITY_SOURCE_MCP_GATEWAY,
                            machine_id: Some(gw.machine_id),
                            machine_name: Some(gw.machine_name),
                            machine_token_id: Some(gw.machine_token_id),
                            project_id: gw.project_id,
                            project_key: gw.project_key,
                            agent_slug: Some(gw.agent_slug),
                            agent_raw: gw.agent_raw,
                            mcp_method: "tools/call",
                            target_kind: Some(TARGET_KIND_MCP_SERVER),
                            mcp_server_id: Some(resolved.server.id),
                            server_slug: Some(resolved.server.slug),
                            custom_tool_id: None,
                            tool_name: Some(exposed_name),
                            status,
                            request_summary: req_summary,
                            response_summary: Some(json!({ "error": err_text })),
                            console_output: None,
                            duration_ms,
                            client_ip: gw.client_ip,
                        })
                        .await;

                        Ok(CallToolResult::error(vec![ContentBlock::text(err_text)]).into())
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

    let app_url = laravel::config().app.url.clone();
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

    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true)
        .with_allowed_hosts(allowed_hosts)
        .enforce_origin_validation()
        .with_max_request_body_bytes(MAX_GATEWAY_BODY_BYTES);

    StreamableHttpService::new(
        move || Ok(GatewayServerHandler::new(laravel_ctx.clone())),
        Arc::new(LocalSessionManager::default()),
        config,
    )
}
