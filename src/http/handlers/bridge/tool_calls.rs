use std::time::Instant;

use laravel::http::{NoContent, StatusCode};
use laravel::model::update;
use laravel::prelude::*;
use rmcp::model::JsonObject;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::http::handlers::mcp_gateway::{authenticate_machine_token, resolve_gateway_context};
use crate::models::{
    ACTIVITY_SOURCE_LOCAL_BRIDGE, ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_ERROR, ACTIVITY_STATUS_OK,
    ACTIVITY_STATUS_TIMEOUT, ActivityLog, TARGET_KIND_GATEWAY, TARGET_KIND_MCP_SERVER, redact_and_summarize_json,
};
use crate::services::audit;
use crate::services::gateway::{GatewayContext, is_valid_exposed_tool_name};
use crate::services::policy::{self, ResolvedToolCall};

const MAX_ERROR_CHARS: usize = 2_000;

#[derive(Deserialize)]
struct ToolCallRequest {
    tool: String,
    #[serde(default)]
    arguments: Option<JsonObject>,
}

#[derive(Deserialize)]
struct ToolCallOutcome {
    status: String,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    response_bytes: u64,
    #[serde(default)]
    is_error: bool,
    error: Option<String>,
}

/// Authorizes one call to a local tool and opens its activity log entry before the bridge runs it.
pub async fn store(request: Request) -> laravel::Result<Response> {
    let started = Instant::now();
    let gateway = match resolve_gateway_context(&request).await? {
        Ok(gateway) => gateway,
        Err(response) => return Ok(response),
    };

    let call: ToolCallRequest = match serde_json::from_slice(request.content().or_abort(400)?) {
        Ok(call) => call,
        Err(err) => return Ok(unprocessable(format!("Invalid tool call: {err}"))),
    };
    let arguments = call.arguments.map(Value::Object);

    if let Some(reason) = gateway.kill_switch_reason() {
        return Ok(deny(&gateway, &call.tool, arguments, reason.to_owned(), started).await);
    }

    if !is_valid_exposed_tool_name(&call.tool) {
        let reason = "Tool not found or invalid tool name.".to_owned();
        return Ok(deny(&gateway, &call.tool, arguments, reason, started).await);
    }

    let (server, tool) = match policy::authorize_tool_call(&gateway.policy_input(), &call.tool).await? {
        Ok(ResolvedToolCall::Upstream { server, tool, .. }) if server.is_local() => (server, tool),
        Ok(_) => {
            return Ok(unprocessable(format!(
                "`{}` does not run locally; call it through the MCP gateway.",
                call.tool
            )));
        }
        Err(denial) => return Ok(deny(&gateway, &call.tool, arguments, denial.message(), started).await),
    };

    let mut entry = gateway.build_activity(
        "tools/call",
        Some(TARGET_KIND_MCP_SERVER),
        Some(server.id),
        Some(server.slug.clone()),
        None,
        Some(tool.exposed_name.clone()),
        ACTIVITY_STATUS_ERROR,
        arguments,
        Some(json!({ "pending": true, "error": "The bridge has not reported a result for this call." })),
        None,
        0,
    );
    entry.source = ACTIVITY_SOURCE_LOCAL_BRIDGE;
    let log = audit::record_activity(entry).await?;

    Ok(Response::new(Json(json!({
        "allowed": true,
        "call_id": log.id,
        "server_id": server.id,
        "upstream_name": tool.upstream_name,
        "timeout_ms": server.timeout_ms,
    }))))
}

/// Closes the activity log entry of an authorized call with what happened on the machine.
pub async fn update(mut activity_log: ActivityLog, request: Request) -> laravel::Result<Response> {
    let (token, _, _) = match authenticate_machine_token(&request).await? {
        Ok(authenticated) => authenticated,
        Err(response) => return Ok(response),
    };

    let awaits_outcome = activity_log.source == ACTIVITY_SOURCE_LOCAL_BRIDGE
        && activity_log.machine_token_id == Some(token.id as i64)
        && activity_log
            .response_summary
            .as_ref()
            .and_then(|summary| summary.get("pending"))
            .and_then(Value::as_bool)
            == Some(true);
    laravel::abort_unless(awaits_outcome, 404)?;

    let outcome: ToolCallOutcome = match serde_json::from_slice(request.content().or_abort(400)?) {
        Ok(outcome) => outcome,
        Err(err) => return Ok(unprocessable(format!("Invalid tool call outcome: {err}"))),
    };

    let status = match outcome.status.as_str() {
        "ok" => ACTIVITY_STATUS_OK,
        "error" => ACTIVITY_STATUS_ERROR,
        "timeout" => ACTIVITY_STATUS_TIMEOUT,
        other => return Ok(unprocessable(format!("Unknown status `{other}`."))),
    };
    let summary = match outcome.error {
        Some(error) => json!({ "error": error.chars().take(MAX_ERROR_CHARS).collect::<String>() }),
        None => json!({ "is_error": outcome.is_error, "bytes": outcome.response_bytes }),
    };

    update!(activity_log {
        status: status,
        response_summary: Some(redact_and_summarize_json(&summary)),
        duration_ms: outcome.duration_ms.min(i32::MAX as u64) as i32,
    })
    .await?;

    Ok(NoContent.into_response())
}

async fn deny(
    gateway: &GatewayContext,
    tool: &str,
    arguments: Option<Value>,
    reason: String,
    started: Instant,
) -> Response {
    let mut entry = gateway.build_activity(
        "tools/call",
        Some(TARGET_KIND_GATEWAY),
        None,
        None,
        None,
        Some(tool.chars().take(255).collect()),
        ACTIVITY_STATUS_DENIED,
        arguments,
        Some(json!({ "error": reason })),
        None,
        started.elapsed().as_millis() as u64,
    );
    entry.source = ACTIVITY_SOURCE_LOCAL_BRIDGE;
    audit::record_activity_logged(entry).await;

    Response::new(Json(json!({ "allowed": false, "reason": reason })))
}

fn unprocessable(message: String) -> Response {
    Response::new((StatusCode::UNPROCESSABLE_ENTITY, Json(json!({ "error": message }))))
}
