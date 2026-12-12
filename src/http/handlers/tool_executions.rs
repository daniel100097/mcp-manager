use laravel::http::StatusCode;
use laravel::prelude::*;
use serde::Deserialize;
use serde_json::json;

use crate::actions::tool_executions::{ToolExecutionError, execute_custom_tool_action, execute_upstream_tool};
use crate::models::{CustomTool, CustomToolPolicy, McpTool, McpToolPolicy, User};
use crate::services::js_runtime::JsToolError;

#[derive(Debug, Deserialize)]
struct ExecuteToolPayload {
    pub target_kind: String,
    pub target_id: u64,
    /// Raw JSON string so global `TrimStrings` and `ConvertEmptyStringsToNull` never
    /// mutate empty strings or leading/trailing whitespace inside user tool arguments.
    #[serde(default)]
    pub arguments_json: String,
}

pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Response> {
    let raw = request.content().or_abort(400)?;
    let payload: ExecuteToolPayload = match serde_json::from_slice(raw) {
        Ok(p) => p,
        Err(err) => {
            return Ok(Response::new((
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({
                    "error": format!("Invalid request payload: {err}"),
                })),
            )));
        }
    };

    match payload.target_kind.as_str() {
        "mcp_tool" => {
            let Some(tool) = McpTool::find(payload.target_id).await? else {
                return Err(laravel::abort(404));
            };
            user.authorize(McpToolPolicy::view, &tool).await?;

            match execute_upstream_tool(&tool, &payload.arguments_json).await? {
                Ok(output) => Ok(Response::new(Json(output))),
                Err(err) => Ok(map_execution_error(err)),
            }
        }
        "custom_tool" => {
            let Some(tool) = CustomTool::find(payload.target_id).await? else {
                return Err(laravel::abort(404));
            };
            user.authorize(CustomToolPolicy::view, &tool).await?;

            match execute_custom_tool_action(&tool, &payload.arguments_json).await? {
                Ok(output) => Ok(Response::new(Json(output))),
                Err(err) => Ok(map_execution_error(err)),
            }
        }
        other => Ok(Response::new((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({
                "error": format!("Unsupported target_kind `{other}`"),
            })),
        ))),
    }
}

fn map_execution_error(err: ToolExecutionError) -> Response {
    let (status, message) = match &err {
        ToolExecutionError::InvalidJson(_)
        | ToolExecutionError::ArgumentsMustBeObject
        | ToolExecutionError::SchemaValidation(_) => (StatusCode::UNPROCESSABLE_ENTITY, err.to_string()),
        ToolExecutionError::ToolRemovedUpstream
        | ToolExecutionError::ServerDisabled
        | ToolExecutionError::CustomToolDisabled
        | ToolExecutionError::LocalServer
        | ToolExecutionError::NoLongerShared(_) => (StatusCode::CONFLICT, err.to_string()),
        ToolExecutionError::ServerNotFound => (StatusCode::NOT_FOUND, err.to_string()),
        ToolExecutionError::Upstream(up) if up.is_auth_required() => (StatusCode::UNAUTHORIZED, err.to_string()),
        ToolExecutionError::Upstream(_) => (StatusCode::BAD_GATEWAY, err.to_string()),
        ToolExecutionError::CustomTool(JsToolError::InvalidArguments(_) | JsToolError::ConfigError(_)) => {
            (StatusCode::UNPROCESSABLE_ENTITY, err.to_string())
        }
        ToolExecutionError::CustomTool(JsToolError::ConcurrencyLimit) => {
            (StatusCode::TOO_MANY_REQUESTS, err.to_string())
        }
        ToolExecutionError::CustomTool(JsToolError::Timeout(_)) => (StatusCode::GATEWAY_TIMEOUT, err.to_string()),
        ToolExecutionError::CustomTool(JsToolError::Runtime(_)) => (StatusCode::BAD_GATEWAY, err.to_string()),
        ToolExecutionError::CustomTool(JsToolError::Internal(inner)) => {
            tracing::error!(error = %inner, "internal error during playground custom tool execution");
            (StatusCode::INTERNAL_SERVER_ERROR, "Internal server error".to_owned())
        }
    };
    Response::new((status, Json(json!({ "error": message }))))
}
