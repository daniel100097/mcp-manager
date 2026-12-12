use laravel::http::StatusCode;
use laravel::prelude::*;
use rmcp::model::Tool;
use serde::Deserialize;
use serde_json::json;

use crate::actions::mcp_servers::{record_sync_error, save_listed_tools};
use crate::http::handlers::mcp_gateway::resolve_gateway_context;
use crate::models::McpServer;
use crate::services::policy;

const MAX_REPORTED_TOOLS: usize = 500;
const MAX_ERROR_CHARS: usize = 2_000;

/// What the bridge found after launching a local server: its tools, or why it failed to start.
#[derive(Deserialize)]
struct ToolReport {
    #[serde(default)]
    tools: Vec<Tool>,
    protocol_version: Option<String>,
    error: Option<String>,
}

pub async fn update(mcp_server: McpServer, request: Request) -> laravel::Result<Response> {
    let gateway = match resolve_gateway_context(&request).await? {
        Ok(gateway) => gateway,
        Err(response) => return Ok(response),
    };

    let runs_here = mcp_server.user_id == gateway.user_id
        && mcp_server.is_local()
        && !mcp_server.is_local_only()
        && mcp_server.is_enabled
        && gateway.kill_switch_reason().is_none()
        && policy::check_server_assignment(&gateway.policy_input(), &mcp_server)
            .await?
            .is_ok();
    laravel::abort_unless(runs_here, 404)?;

    let report: ToolReport = match serde_json::from_slice(request.content().or_abort(400)?) {
        Ok(report) => report,
        Err(err) => return Ok(unprocessable(format!("Invalid tool report: {err}"))),
    };

    if let Some(error) = report.error {
        let message: String = error.chars().take(MAX_ERROR_CHARS).collect();
        record_sync_error(mcp_server.id, &format!("{}: {message}", gateway.machine_name)).await?;
        return Ok(Response::new(Json(json!({ "tool_count": 0 }))));
    }

    if report.tools.len() > MAX_REPORTED_TOOLS {
        return Ok(unprocessable(format!(
            "A server may report at most {MAX_REPORTED_TOOLS} tools."
        )));
    }

    let tool_count = save_listed_tools(mcp_server, report.tools, report.protocol_version).await?;

    Ok(Response::new(Json(json!({ "tool_count": tool_count }))))
}

fn unprocessable(message: String) -> Response {
    Response::new((StatusCode::UNPROCESSABLE_ENTITY, Json(json!({ "error": message }))))
}
