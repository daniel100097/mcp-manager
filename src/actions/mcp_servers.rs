use std::collections::{HashMap, HashSet};

use laravel::db;
use laravel::model::{create, update};
use rmcp::model::Tool;

use crate::models::{
    AuthInjectionConfig, McpServer, McpTool, NEW_TOOLS_DISABLE_ALL, NEW_TOOLS_READ_ONLY_HINT_ONLY, NamedTool,
    SYNC_STATUS_AUTH_REQUIRED, SYNC_STATUS_ERROR, SYNC_STATUS_OK, SYNC_STATUS_PENDING, User, exposed_tool_names,
    generate_exposed_name,
};
use crate::services::upstream_mcp;

const LOCAL_SYNC_HINT: &str = "Local servers sync when `mcp-manager bridge` starts on an assigned machine.";
const NO_LONGER_SHARED: &str = "The owner no longer shares this MCP server.";
const MAX_SLUG_LEN: usize = 24;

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

    if server.is_linked() {
        return mirror_shared_tools(server).await;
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
        Ok(tool_count) => {
            sync_linked_servers(mcp_server_id).await?;
            Ok(SyncOutcome {
                status: SYNC_STATUS_OK,
                tool_count,
                error: None,
            })
        }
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

/// Renames the user's MCP tools to what the naming rules give them now: their server's tool prefix in
/// front, or their own name where the server has none.
pub async fn refresh_tool_names(user_id: u64) -> laravel::Result<()> {
    let servers: HashMap<u64, McpServer> = McpServer::query()
        .filter(McpServer::user_id.eq(user_id))
        .get()
        .await?
        .into_iter()
        .map(|server| (server.id, server))
        .collect();

    let tools = McpTool::query()
        .filter(McpTool::user_id.eq(user_id))
        .order_by(McpTool::id.asc())
        .get()
        .await?;
    let to_name: Vec<NamedTool<'_>> = tools
        .iter()
        .map(|tool| {
            let server = servers.get(&tool.mcp_server_id);
            NamedTool {
                server_slug: server.map_or("server", |server| server.slug.as_str()),
                tool_prefix: server.map_or("", |server| server.tool_prefix.as_str()),
                upstream_name: &tool.upstream_name,
            }
        })
        .collect();
    let names = exposed_tool_names(&to_name, &HashSet::new());

    let mut renamed: Vec<(McpTool, String)> = tools
        .into_iter()
        .zip(names)
        .filter(|(tool, name)| tool.exposed_name != *name)
        .collect();
    if renamed.is_empty() {
        return Ok(());
    }

    db::transaction(async |_tx| {
        // Tools may trade names, which the unique index only allows through a name none of them ends up with...
        for (tool, _) in &mut renamed {
            let parked = format!("renaming__{}", tool.id);
            update!(tool { exposed_name: parked }).await?;
        }
        for (tool, name) in &mut renamed {
            update!(tool {
                exposed_name: name.as_str(),
            })
            .await?;
        }

        Ok(())
    })
    .await
}

/// Adds another user's shared server to `user`'s account as a linked server holding a copy of its tools.
pub async fn link_shared_server(user: &User, source: &McpServer) -> laravel::Result<McpServer> {
    let mut slug = source.slug.clone();
    let mut suffix = 2u32;

    let linked = loop {
        let created = create!(McpServer {
            user_id: user.id,
            name: &source.name,
            slug: &slug,
            endpoint_url: "",
            auth_injection_config: AuthInjectionConfig::default(),
            linked_server_id: Some(source.id),
            sync_status: SYNC_STATUS_PENDING,
            timeout_ms: source.timeout_ms,
        })
        .await;

        match created {
            Ok(linked) => break linked,
            // The user already has a server with this slug, so the linked one gets a numbered slug...
            Err(err) if db::is_unique_violation(&err) && suffix <= 50 => {
                let ending = format!("_{suffix}");
                let base: String = source.slug.chars().take(MAX_SLUG_LEN - ending.len()).collect();
                slug = format!("{}{ending}", base.trim_end_matches('_'));
                suffix += 1;
            }
            Err(err) => return Err(err),
        }
    };

    mirror_shared_tools(linked.clone()).await?;

    Ok(linked)
}

/// Refreshes the linked servers of other users after their shared source changed.
pub async fn sync_linked_servers(source_id: u64) -> laravel::Result<()> {
    let linked_servers = McpServer::query()
        .filter(McpServer::linked_server_id.eq(source_id))
        .get()
        .await?;

    for linked in linked_servers {
        mirror_shared_tools(linked).await?;
    }

    Ok(())
}

/// Copies the tools a shared server currently offers into one linked server.
async fn mirror_shared_tools(mut linked: McpServer) -> laravel::Result<SyncOutcome> {
    let source = match linked.linked_server_id {
        Some(source_id) => McpServer::find(source_id).await?,
        None => None,
    };
    let Some(source) = source.filter(McpServer::is_offered_to_others) else {
        update!(linked {
            sync_status: SYNC_STATUS_ERROR,
            last_sync_error: Some(NO_LONGER_SHARED),
        })
        .await?;

        return Ok(SyncOutcome {
            status: SYNC_STATUS_ERROR,
            tool_count: 0,
            error: Some(NO_LONGER_SHARED.to_owned()),
        });
    };

    let offered = McpTool::query()
        .filter(
            McpTool::mcp_server_id.eq(source.id)
                & McpTool::is_enabled.eq(true)
                & McpTool::is_removed_upstream.eq(false),
        )
        .get()
        .await?;
    let tools: Vec<Tool> = offered
        .into_iter()
        .filter_map(|tool| serde_json::from_value(tool.raw_definition).ok())
        .collect();

    let tool_count = save_listed_tools(linked, tools, source.detected_protocol_version).await?;

    Ok(SyncOutcome {
        status: SYNC_STATUS_OK,
        tool_count,
        error: None,
    })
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

    let tool_count = db::transaction(async |_tx| {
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
                // A prefixed name is always free, so the tool starts with one until all names are settled below...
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
    .await?;

    refresh_tool_names(user_id).await?;

    Ok(tool_count)
}
