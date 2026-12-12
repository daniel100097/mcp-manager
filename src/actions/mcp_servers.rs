use std::collections::{HashMap, HashSet};

use laravel::db;
use laravel::model::{create, update};
use rmcp::model::Tool;

use crate::models::{
    McpServer, McpTool, NEW_TOOLS_DISABLE_ALL, NEW_TOOLS_READ_ONLY_HINT_ONLY, SYNC_STATUS_AUTH_REQUIRED,
    SYNC_STATUS_ERROR, SYNC_STATUS_OK, SYNC_STATUS_PENDING, generate_exposed_name,
};
use crate::services::upstream_mcp;

const LOCAL_SYNC_HINT: &str = "Local servers sync when `mcp-manager bridge` starts on an assigned machine.";

pub struct SyncOutcome {
    pub status: &'static str,
    pub tool_count: usize,
    pub error: Option<String>,
}

pub async fn sync_tools(mcp_server_id: u64) -> laravel::Result<SyncOutcome> {
    let Some(mut server) = McpServer::find(mcp_server_id).await? else {
        return Ok(SyncOutcome {
            status: SYNC_STATUS_ERROR,
            tool_count: 0,
            error: Some("MCP server no longer exists.".to_owned()),
        });
    };

    if server.is_local() {
        return Ok(SyncOutcome {
            status: SYNC_STATUS_PENDING,
            tool_count: 0,
            error: Some(LOCAL_SYNC_HINT.to_owned()),
        });
    }

    let listed = match upstream_mcp::session_pool().list_tools(&server).await {
        Ok(listed) => listed,
        Err(err) => {
            let status = if err.is_auth_required() {
                SYNC_STATUS_AUTH_REQUIRED
            } else {
                SYNC_STATUS_ERROR
            };
            let message = err.to_string();
            update!(server {
                sync_status: status,
                last_sync_error: Some(&message),
            })
            .await?;

            return Ok(SyncOutcome {
                status,
                tool_count: 0,
                error: Some(message),
            });
        }
    };

    match save_listed_tools(server, listed.tools, listed.protocol_version).await {
        Ok(tool_count) => Ok(SyncOutcome {
            status: SYNC_STATUS_OK,
            tool_count,
            error: None,
        }),
        Err(err) => {
            let message = format!("Failed to save synced tools: {err}");
            let _ = record_sync_error(mcp_server_id, &message).await;
            Ok(SyncOutcome {
                status: SYNC_STATUS_ERROR,
                tool_count: 0,
                error: Some(message),
            })
        }
    }
}

pub async fn record_sync_error(mcp_server_id: u64, message: &str) -> laravel::Result<()> {
    if let Some(mut server) = McpServer::find(mcp_server_id).await? {
        update!(server {
            sync_status: SYNC_STATUS_ERROR,
            last_sync_error: Some(message),
        })
        .await?;
    }

    Ok(())
}

/// Reconciles `mcp_tools` with the tools a server currently reports, keeping user toggles and overrides.
pub async fn save_listed_tools(
    mut server: McpServer,
    tools: Vec<Tool>,
    protocol_version: Option<String>,
) -> laravel::Result<usize> {
    let now = laravel::now();
    let user_id = server.user_id;
    let server_slug = server.slug.clone();
    let default_mode = server.default_new_tools_mode.clone();

    db::transaction(async |_tx| {
        let existing_server_tools = McpTool::query()
            .filter(McpTool::mcp_server_id.eq(server.id))
            .get()
            .await?;

        let mut existing_by_upstream: HashMap<String, McpTool> = existing_server_tools
            .into_iter()
            .map(|tool| (tool.upstream_name.clone(), tool))
            .collect();

        let all_user_tools = McpTool::query().filter(McpTool::user_id.eq(user_id)).get().await?;
        let mut used_exposed_names: HashSet<String> =
            all_user_tools.into_iter().map(|tool| tool.exposed_name).collect();

        let mut seen_upstream: HashSet<String> = HashSet::with_capacity(tools.len());

        for tool in tools {
            let upstream_name = tool.name.to_string();
            // Deduplicate if an upstream server returns duplicate tool names.
            if !seen_upstream.insert(upstream_name.clone()) {
                continue;
            }
            let raw_definition = serde_json::to_value(&tool)?;

            if let Some(mut existing) = existing_by_upstream.remove(&upstream_name) {
                update!(existing {
                    raw_definition: raw_definition,
                    is_removed_upstream: false,
                    last_seen_at: now.clone(),
                })
                .await?;
            } else {
                let exposed_name = generate_exposed_name(&server_slug, &upstream_name, &used_exposed_names);
                used_exposed_names.insert(exposed_name.clone());

                let initial_enabled = match default_mode.as_str() {
                    NEW_TOOLS_DISABLE_ALL => false,
                    NEW_TOOLS_READ_ONLY_HINT_ONLY => tool
                        .annotations
                        .as_ref()
                        .and_then(|a| a.read_only_hint)
                        .unwrap_or(false),
                    _ => true,
                };

                create!(McpTool {
                    user_id,
                    mcp_server_id: server.id,
                    upstream_name,
                    exposed_name,
                    raw_definition,
                    is_enabled: initial_enabled,
                    is_removed_upstream: false,
                    last_seen_at: now.clone(),
                })
                .await?;
            }
        }

        // Mark tools no longer returned by upstream without destroying overrides.
        for (_, mut removed) in existing_by_upstream {
            if !removed.is_removed_upstream {
                update!(removed {
                    is_removed_upstream: true,
                })
                .await?;
            }
        }

        update!(server {
            detected_protocol_version: protocol_version.clone(),
            sync_status: SYNC_STATUS_OK,
            last_synced_at: Some(now.clone()),
            last_sync_error: None::<String>,
        })
        .await?;

        Ok(seen_upstream.len())
    })
    .await
}
