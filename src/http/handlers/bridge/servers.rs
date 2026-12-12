use std::collections::BTreeMap;

use laravel::prelude::*;
use serde::Serialize;
use serde_json::json;

use crate::http::handlers::mcp_gateway::resolve_gateway_context;
use crate::models::{Credential, McpServer};
use crate::services::policy;

#[derive(Serialize)]
struct LocalServerLaunch {
    id: u64,
    slug: String,
    tool_prefix: String,
    name: String,
    command: String,
    args: Vec<String>,
    env: BTreeMap<String, String>,
    cwd: Option<String>,
    timeout_ms: i32,
    local_only: bool,
}

pub async fn index(request: Request) -> laravel::Result<Response> {
    let gateway = match resolve_gateway_context(&request).await? {
        Ok(gateway) => gateway,
        Err(response) => return Ok(response),
    };

    let mut launches = Vec::new();
    if gateway.kill_switch_reason().is_none() {
        for server in policy::resolve_local_servers(&gateway.policy_input()).await? {
            if let Some(launch) = launch_config(server).await? {
                launches.push(launch);
            }
        }
    }

    Ok(Json(json!({ "servers": launches })).with_header("cache-control", "no-store"))
}

async fn launch_config(server: McpServer) -> laravel::Result<Option<LocalServerLaunch>> {
    let Some(config) = server.local_config else {
        return Ok(None);
    };

    let mut env = config.env;
    if let Some(secret_env) = config.secret_env
        && let Some(credential_id) = server.credential_id
        && let Some(credential) =
            Credential::first_where(Credential::id.eq(credential_id) & Credential::user_id.eq(server.user_id)).await?
        && let Some(secret) = credential.secret_payload.static_secret_value()
    {
        env.insert(secret_env, secret.to_owned());
    }

    Ok(Some(LocalServerLaunch {
        id: server.id,
        slug: server.slug,
        tool_prefix: server.tool_prefix,
        name: server.name,
        command: config.command,
        args: config.args,
        env,
        cwd: config.cwd,
        timeout_ms: server.timeout_ms,
        local_only: config.local_only,
    }))
}
