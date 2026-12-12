use std::collections::{HashMap, HashSet};

use serde::Serialize;
use serde_json::{Value, json};

use crate::models::{
    CustomTool, McpAssignment, McpServer, McpTool, TRANSPORT_LOCAL_STDIO, ToolOverride, extract_upload_fields,
};

#[derive(Debug, Clone)]
pub struct PolicyInput {
    pub user_id: u64,
    pub machine_id: u64,
    pub project_id: Option<u64>,
    pub agent_slug: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct EffectiveTool {
    pub target_kind: String,
    pub mcp_tool_id: Option<u64>,
    pub mcp_server_id: Option<u64>,
    pub custom_tool_id: Option<u64>,
    pub server_name: String,
    pub server_slug: String,
    pub upstream_name: String,
    pub exposed_name: String,
    pub raw_definition: Value,
    pub description: Option<String>,
    pub input_schema: Value,
    pub upload_fields: Vec<String>,
    pub source_scope: String,
    pub is_local: bool,
}

#[derive(Debug, Clone)]
pub enum ResolvedToolCall {
    Upstream {
        server: Box<McpServer>,
        tool: Box<McpTool>,
        /// The server to connect to: `server` itself, or the shared server it links to.
        connection: Box<McpServer>,
    },
    Custom {
        tool: Box<CustomTool>,
    },
}

#[derive(Debug, Clone)]
pub enum PolicyDenial {
    NotFound,
    ServerDisabled(String),
    NotAssigned(String),
    AgentFiltered(String),
    ToolDisabled(String),
    NoLongerShared(String),
}

impl PolicyDenial {
    pub fn message(&self) -> String {
        match self {
            Self::NotFound => "Tool not found or not available in this context.".to_owned(),
            Self::ServerDisabled(slug) => format!("MCP server `{slug}` is currently disabled."),
            Self::NotAssigned(slug) => {
                format!("`{slug}` is not assigned to this machine or project.")
            }
            Self::AgentFiltered(agent) => {
                format!("Agent `{agent}` is not permitted to use this tool.")
            }
            Self::ToolDisabled(name) => format!("Tool `{name}` is disabled by policy."),
            Self::NoLongerShared(slug) => {
                format!("`{slug}` is a shared MCP server whose owner no longer offers it or this tool.")
            }
        }
    }
}

/// Evaluates SPEC §7 effective toolset for `(user_id, machine_id, project_id, agent_slug)`.
pub async fn resolve_effective_tools(input: &PolicyInput) -> laravel::Result<Vec<EffectiveTool>> {
    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(input.user_id))
        .get()
        .await?;

    let mut machine_server_assignments: HashMap<u64, &McpAssignment> = HashMap::new();
    let mut project_server_assignments: HashMap<u64, &McpAssignment> = HashMap::new();
    let mut machine_custom_assignments: HashMap<u64, &McpAssignment> = HashMap::new();
    let mut project_custom_assignments: HashMap<u64, &McpAssignment> = HashMap::new();

    for assignment in &assignments {
        if let Some(server_id) = assignment.mcp_server_id {
            if assignment.machine_id == Some(input.machine_id) {
                machine_server_assignments.insert(server_id, assignment);
            }
            if input.project_id.is_some() && assignment.project_id == input.project_id {
                project_server_assignments.insert(server_id, assignment);
            }
        } else if let Some(custom_id) = assignment.custom_tool_id {
            if assignment.machine_id == Some(input.machine_id) {
                machine_custom_assignments.insert(custom_id, assignment);
            }
            if input.project_id.is_some() && assignment.project_id == input.project_id {
                project_custom_assignments.insert(custom_id, assignment);
            }
        }
    }

    let mut effective = Vec::new();

    // 1. Resolve upstream MCP server tools
    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(input.user_id) & McpServer::is_enabled.eq(true))
        .order_by(McpServer::slug.asc())
        .get()
        .await?;

    let offered_sources = offered_shared_sources(&servers).await?;

    let mut active_servers: HashMap<u64, (&McpServer, &'static str)> = HashMap::new();
    for server in &servers {
        if let Some(source_id) = server.linked_server_id
            && !offered_sources.contains(&source_id)
        {
            continue;
        }

        let resolved_scope = resolve_scope(
            project_server_assignments.get(&server.id).copied(),
            machine_server_assignments.get(&server.id).copied(),
        );

        if let Some((assignment, scope_label)) = resolved_scope
            && assignment.allows_agent(&input.agent_slug)
        {
            active_servers.insert(server.id, (server, scope_label));
        }
    }

    if !active_servers.is_empty() {
        let overrides = ToolOverride::query()
            .filter(ToolOverride::user_id.eq(input.user_id))
            .get()
            .await?;

        let mut machine_overrides: HashMap<u64, bool> = HashMap::new();
        let mut project_overrides: HashMap<u64, bool> = HashMap::new();

        for ov in overrides {
            if ov.machine_id == Some(input.machine_id) {
                machine_overrides.insert(ov.mcp_tool_id, ov.is_enabled);
            }
            if input.project_id.is_some() && ov.project_id == input.project_id {
                project_overrides.insert(ov.mcp_tool_id, ov.is_enabled);
            }
        }

        let tools = McpTool::query()
            .filter(McpTool::user_id.eq(input.user_id) & McpTool::is_removed_upstream.eq(false))
            .order_by(McpTool::exposed_name.asc())
            .get()
            .await?;

        for tool in tools {
            let Some((server, scope_label)) = active_servers.get(&tool.mcp_server_id) else {
                continue;
            };

            // Per-tool override precedence: Project override > Machine override > Server default.
            let is_enabled = project_overrides
                .get(&tool.id)
                .copied()
                .or_else(|| machine_overrides.get(&tool.id).copied())
                .unwrap_or(tool.is_enabled);

            if !is_enabled {
                continue;
            }

            let description = tool.description().map(ToOwned::to_owned);
            let input_schema = tool.input_schema();
            effective.push(EffectiveTool {
                target_kind: "mcp_server".to_owned(),
                mcp_tool_id: Some(tool.id),
                mcp_server_id: Some(server.id),
                custom_tool_id: None,
                server_name: server.name.clone(),
                server_slug: server.slug.clone(),
                upstream_name: tool.upstream_name,
                exposed_name: tool.exposed_name,
                raw_definition: tool.raw_definition,
                description,
                input_schema,
                upload_fields: Vec::new(),
                source_scope: (*scope_label).to_owned(),
                is_local: server.is_local(),
            });
        }
    }

    // 2. Resolve custom JS tools
    let custom_tools = CustomTool::query()
        .filter(CustomTool::user_id.eq(input.user_id) & CustomTool::is_enabled.eq(true))
        .order_by(CustomTool::exposed_name.asc())
        .get()
        .await?;

    for tool in custom_tools {
        let resolved_scope = resolve_scope(
            project_custom_assignments.get(&tool.id).copied(),
            machine_custom_assignments.get(&tool.id).copied(),
        );

        let Some((assignment, scope_label)) = resolved_scope else {
            continue;
        };
        if !assignment.allows_agent(&input.agent_slug) {
            continue;
        }

        let upload_fields = extract_upload_fields(&tool.input_schema);
        let wire_schema = tool.wire_input_schema();
        let mut raw_def = json!({
            "name": tool.exposed_name,
            "description": tool.description,
            "inputSchema": wire_schema,
        });
        if !upload_fields.is_empty() {
            raw_def["_meta"] = json!({
                "io.mcp-manager/uploadFields": upload_fields,
            });
        }

        effective.push(EffectiveTool {
            target_kind: "custom_tool".to_owned(),
            mcp_tool_id: None,
            mcp_server_id: None,
            custom_tool_id: Some(tool.id),
            server_name: "Custom Tool".to_owned(),
            server_slug: "custom".to_owned(),
            upstream_name: tool.slug.clone(),
            exposed_name: tool.exposed_name.clone(),
            raw_definition: raw_def,
            description: Some(tool.description.clone()),
            input_schema: tool.input_schema.clone(),
            upload_fields,
            source_scope: scope_label.to_owned(),
            is_local: false,
        });
    }

    effective.sort_by(|a, b| a.exposed_name.cmp(&b.exposed_name));
    Ok(effective)
}

/// Strictly re-evaluates policy on every `tools/call` for a specific `exposed_name`.
pub async fn authorize_tool_call(
    input: &PolicyInput,
    exposed_name: &str,
) -> laravel::Result<Result<ResolvedToolCall, PolicyDenial>> {
    if exposed_name.starts_with("custom__") {
        let Some(tool) =
            CustomTool::first_where(CustomTool::user_id.eq(input.user_id) & CustomTool::exposed_name.eq(exposed_name))
                .await?
        else {
            return Ok(Err(PolicyDenial::NotFound));
        };

        if !tool.is_enabled {
            return Ok(Err(PolicyDenial::ToolDisabled(tool.exposed_name)));
        }

        let project_assignment = match input.project_id {
            Some(project_id) => {
                McpAssignment::first_where(
                    McpAssignment::user_id.eq(input.user_id)
                        & McpAssignment::project_id.eq(project_id)
                        & McpAssignment::custom_tool_id.eq(tool.id),
                )
                .await?
            }
            None => None,
        };

        let machine_assignment = McpAssignment::first_where(
            McpAssignment::user_id.eq(input.user_id)
                & McpAssignment::machine_id.eq(input.machine_id)
                & McpAssignment::custom_tool_id.eq(tool.id),
        )
        .await?;

        let Some((active_assignment, _)) = resolve_scope(project_assignment.as_ref(), machine_assignment.as_ref())
        else {
            return Ok(Err(PolicyDenial::NotAssigned(tool.exposed_name)));
        };

        if !active_assignment.allows_agent(&input.agent_slug) {
            return Ok(Err(PolicyDenial::AgentFiltered(input.agent_slug.clone())));
        }

        return Ok(Ok(ResolvedToolCall::Custom { tool: Box::new(tool) }));
    }

    let Some(tool) = McpTool::first_where(
        McpTool::user_id.eq(input.user_id)
            & McpTool::exposed_name.eq(exposed_name)
            & McpTool::is_removed_upstream.eq(false),
    )
    .await?
    else {
        return Ok(Err(PolicyDenial::NotFound));
    };

    let Some(server) =
        McpServer::first_where(McpServer::id.eq(tool.mcp_server_id) & McpServer::user_id.eq(input.user_id)).await?
    else {
        return Ok(Err(PolicyDenial::NotFound));
    };

    if !server.is_enabled {
        return Ok(Err(PolicyDenial::ServerDisabled(server.slug)));
    }

    if let Err(denial) = check_server_assignment(input, &server).await? {
        return Ok(Err(denial));
    }

    let project_override = match input.project_id {
        Some(project_id) => ToolOverride::first_where(
            ToolOverride::user_id.eq(input.user_id)
                & ToolOverride::project_id.eq(project_id)
                & ToolOverride::mcp_tool_id.eq(tool.id),
        )
        .await?
        .map(|ov| ov.is_enabled),
        None => None,
    };

    let machine_override = ToolOverride::first_where(
        ToolOverride::user_id.eq(input.user_id)
            & ToolOverride::machine_id.eq(input.machine_id)
            & ToolOverride::mcp_tool_id.eq(tool.id),
    )
    .await?
    .map(|ov| ov.is_enabled);

    let effective_enabled = project_override.or(machine_override).unwrap_or(tool.is_enabled);

    if !effective_enabled {
        return Ok(Err(PolicyDenial::ToolDisabled(tool.exposed_name)));
    }

    let connection = match connection_server(&server, &tool.upstream_name).await? {
        Ok(connection) => connection,
        Err(denial) => return Ok(Err(denial)),
    };

    Ok(Ok(ResolvedToolCall::Upstream {
        server: Box::new(server),
        tool: Box::new(tool),
        connection: Box::new(connection),
    }))
}

/// The server whose endpoint and credentials serve calls to `server`: itself, or the shared server it
/// links to. A linked server only works while its owner still offers the server and the tool.
pub async fn connection_server(
    server: &McpServer,
    upstream_tool: &str,
) -> laravel::Result<Result<McpServer, PolicyDenial>> {
    let Some(source_id) = server.linked_server_id else {
        return Ok(Ok(server.clone()));
    };

    let source = McpServer::find(source_id)
        .await?
        .filter(McpServer::is_offered_to_others);
    let Some(source) = source else {
        return Ok(Err(PolicyDenial::NoLongerShared(server.slug.clone())));
    };

    let tool_is_offered = McpTool::query()
        .filter(
            McpTool::mcp_server_id.eq(source.id)
                & McpTool::upstream_name.eq(upstream_tool)
                & McpTool::is_enabled.eq(true)
                & McpTool::is_removed_upstream.eq(false),
        )
        .exists()
        .await?;
    if !tool_is_offered {
        return Ok(Err(PolicyDenial::NoLongerShared(server.slug.clone())));
    }

    Ok(Ok(source))
}

/// Ids of the shared servers that `servers` link to and whose owners still offer them.
async fn offered_shared_sources(servers: &[McpServer]) -> laravel::Result<HashSet<u64>> {
    let source_ids: Vec<u64> = servers.iter().filter_map(|server| server.linked_server_id).collect();
    if source_ids.is_empty() {
        return Ok(HashSet::new());
    }

    let sources = McpServer::query().filter(McpServer::id.is_in(source_ids)).get().await?;

    Ok(sources
        .into_iter()
        .filter(McpServer::is_offered_to_others)
        .map(|source| source.id)
        .collect())
}

/// Local servers the bridge on this machine should run for the current project and agent.
pub async fn resolve_local_servers(input: &PolicyInput) -> laravel::Result<Vec<McpServer>> {
    let servers = McpServer::query()
        .filter(
            McpServer::user_id.eq(input.user_id)
                & McpServer::is_enabled.eq(true)
                & McpServer::transport_mode.eq(TRANSPORT_LOCAL_STDIO),
        )
        .order_by(McpServer::slug.asc())
        .get()
        .await?;

    let mut active = Vec::with_capacity(servers.len());
    for server in servers {
        if check_server_assignment(input, &server).await?.is_ok() {
            active.push(server);
        }
    }

    Ok(active)
}

pub async fn check_server_assignment(
    input: &PolicyInput,
    server: &McpServer,
) -> laravel::Result<Result<(), PolicyDenial>> {
    let project_assignment = match input.project_id {
        Some(project_id) => {
            McpAssignment::first_where(
                McpAssignment::user_id.eq(input.user_id)
                    & McpAssignment::project_id.eq(project_id)
                    & McpAssignment::mcp_server_id.eq(server.id),
            )
            .await?
        }
        None => None,
    };

    let machine_assignment = McpAssignment::first_where(
        McpAssignment::user_id.eq(input.user_id)
            & McpAssignment::machine_id.eq(input.machine_id)
            & McpAssignment::mcp_server_id.eq(server.id),
    )
    .await?;

    let Some((active_assignment, _)) = resolve_scope(project_assignment.as_ref(), machine_assignment.as_ref()) else {
        return Ok(Err(PolicyDenial::NotAssigned(server.slug.clone())));
    };

    if !active_assignment.allows_agent(&input.agent_slug) {
        return Ok(Err(PolicyDenial::AgentFiltered(input.agent_slug.clone())));
    }

    Ok(Ok(()))
}

fn resolve_scope<'a>(
    project_assignment: Option<&'a McpAssignment>,
    machine_assignment: Option<&'a McpAssignment>,
) -> Option<(&'a McpAssignment, &'static str)> {
    if let Some(proj) = project_assignment {
        if !proj.is_enabled {
            // Explicit project-level suppression overrides any machine-wide assignment.
            None
        } else {
            Some((proj, "project"))
        }
    } else if let Some(mach) = machine_assignment {
        if mach.is_enabled { Some((mach, "machine")) } else { None }
    } else {
        None
    }
}
