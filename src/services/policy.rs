use std::collections::HashMap;

use serde::Serialize;
use serde_json::Value;

use crate::models::{McpAssignment, McpServer, McpTool, ToolOverride};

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
    pub mcp_tool_id: u64,
    pub mcp_server_id: u64,
    pub server_name: String,
    pub server_slug: String,
    pub upstream_name: String,
    pub exposed_name: String,
    pub raw_definition: Value,
    pub description: Option<String>,
    pub input_schema: Value,
    pub source_scope: String,
}

#[derive(Debug, Clone)]
pub struct ResolvedToolCall {
    pub server: McpServer,
    pub tool: McpTool,
}

#[derive(Debug, Clone)]
pub enum PolicyDenial {
    NotFound,
    ServerDisabled(String),
    NotAssigned(String),
    AgentFiltered(String),
    ToolDisabled(String),
}

impl PolicyDenial {
    pub fn message(&self) -> String {
        match self {
            Self::NotFound => "Tool not found or not available in this context.".to_owned(),
            Self::ServerDisabled(slug) => format!("MCP server `{slug}` is currently disabled."),
            Self::NotAssigned(slug) => {
                format!("MCP server `{slug}` is not assigned to this machine or project.")
            }
            Self::AgentFiltered(agent) => {
                format!("Agent `{agent}` is not permitted to use this MCP server.")
            }
            Self::ToolDisabled(name) => format!("Tool `{name}` is disabled by policy."),
        }
    }
}

/// Evaluates SPEC §7 effective toolset for `(user_id, machine_id, project_id, agent_slug)`.
pub async fn resolve_effective_tools(input: &PolicyInput) -> laravel::Result<Vec<EffectiveTool>> {
    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(input.user_id) & McpServer::is_enabled.eq(true))
        .order_by(McpServer::slug.asc())
        .get()
        .await?;

    if servers.is_empty() {
        return Ok(Vec::new());
    }

    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(input.user_id) & !McpAssignment::mcp_server_id.is_null())
        .get()
        .await?;

    let mut machine_assignments: HashMap<u64, &McpAssignment> = HashMap::new();
    let mut project_assignments: HashMap<u64, &McpAssignment> = HashMap::new();

    for assignment in &assignments {
        let Some(server_id) = assignment.mcp_server_id else {
            continue;
        };
        if assignment.machine_id == Some(input.machine_id) {
            machine_assignments.insert(server_id, assignment);
        }
        if input.project_id.is_some() && assignment.project_id == input.project_id {
            project_assignments.insert(server_id, assignment);
        }
    }

    // Resolve active servers & which scope granted them.
    let mut active_servers: HashMap<u64, (&McpServer, &'static str)> = HashMap::new();
    for server in &servers {
        let resolved_scope: Option<(&McpAssignment, &'static str)> =
            if let Some(proj_assignment) = project_assignments.get(&server.id).copied() {
                if !proj_assignment.is_enabled {
                    // Explicit project-level suppression overrides any machine-wide assignment.
                    None
                } else {
                    Some((proj_assignment, "project"))
                }
            } else if let Some(mach_assignment) = machine_assignments.get(&server.id).copied() {
                if mach_assignment.is_enabled {
                    Some((mach_assignment, "machine"))
                } else {
                    None
                }
            } else {
                None
            };

        if let Some((assignment, scope_label)) = resolved_scope
            && assignment.allows_agent(&input.agent_slug)
        {
            active_servers.insert(server.id, (server, scope_label));
        }
    }

    if active_servers.is_empty() {
        return Ok(Vec::new());
    }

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

    let mut effective = Vec::new();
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
            mcp_tool_id: tool.id,
            mcp_server_id: server.id,
            server_name: server.name.clone(),
            server_slug: server.slug.clone(),
            upstream_name: tool.upstream_name,
            exposed_name: tool.exposed_name,
            raw_definition: tool.raw_definition,
            description,
            input_schema,
            source_scope: (*scope_label).to_owned(),
        });
    }

    Ok(effective)
}

/// Strictly re-evaluates policy on every `tools/call` for a specific `exposed_name`.
pub async fn authorize_tool_call(
    input: &PolicyInput,
    exposed_name: &str,
) -> laravel::Result<Result<ResolvedToolCall, PolicyDenial>> {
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

    let active_assignment = if let Some(proj) = project_assignment {
        if !proj.is_enabled {
            return Ok(Err(PolicyDenial::NotAssigned(server.slug)));
        }
        proj
    } else if let Some(mach) = machine_assignment {
        if !mach.is_enabled {
            return Ok(Err(PolicyDenial::NotAssigned(server.slug)));
        }
        mach
    } else {
        return Ok(Err(PolicyDenial::NotAssigned(server.slug)));
    };

    if !active_assignment.allows_agent(&input.agent_slug) {
        return Ok(Err(PolicyDenial::AgentFiltered(input.agent_slug.clone())));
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

    Ok(Ok(ResolvedToolCall { server, tool }))
}
