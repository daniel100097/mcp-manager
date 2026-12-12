use laravel::db;
use laravel::inertia;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::models::{
    AGENT_FILTER_ALL, CustomTool, Machine, McpAssignment, McpAssignmentPolicy, McpServer, Project, User,
    is_valid_agent_filter_mode, normalize_agent_filter_list,
};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreAssignmentInput {
    #[serde(default)]
    pub mcp_server_id: Option<u64>,
    #[serde(default)]
    pub custom_tool_id: Option<u64>,
    #[serde(default)]
    pub machine_id: Option<u64>,
    #[serde(default)]
    pub project_id: Option<u64>,
    #[serde(default = "default_true")]
    pub is_enabled: bool,
    #[serde(default)]
    pub agent_filter_mode: Option<String>,
    // Optional because the "all agents" form submits an empty list, which arrives as null...
    #[serde(default)]
    pub agent_filter_list: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateAssignmentInput {
    #[serde(default)]
    pub is_enabled: Option<bool>,
    #[serde(default)]
    pub agent_filter_mode: Option<String>,
    #[serde(default)]
    pub agent_filter_list: Option<String>,
}

fn default_true() -> bool {
    true
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreAssignmentInput>,
) -> laravel::Result<Redirect> {
    if input.mcp_server_id.is_some() == input.custom_tool_id.is_some() {
        invalid!(mcp_server_id => "Select either an MCP server or a custom tool to assign.");
    }

    if input.machine_id.is_some() == input.project_id.is_some() {
        invalid!(scope => "An assignment must target either a machine or a project, not both.");
    }

    if let Some(server_id) = input.mcp_server_id {
        let server_exists = McpServer::query()
            .filter(McpServer::id.eq(server_id) & McpServer::user_id.eq(user.id))
            .exists()
            .await?;
        if !server_exists {
            invalid!(mcp_server_id => "Selected MCP server was not found.");
        }
    }

    if let Some(custom_id) = input.custom_tool_id {
        let tool_exists = CustomTool::query()
            .filter(CustomTool::id.eq(custom_id) & CustomTool::user_id.eq(user.id))
            .exists()
            .await?;
        if !tool_exists {
            invalid!(custom_tool_id => "Selected custom tool was not found.");
        }
    }

    if let Some(mid) = input.machine_id {
        let machine_exists = Machine::query()
            .filter(Machine::id.eq(mid) & Machine::user_id.eq(user.id))
            .exists()
            .await?;
        if !machine_exists {
            invalid!(machine_id => "Selected machine was not found.");
        }
    }

    if let Some(pid) = input.project_id {
        let project_exists = Project::query()
            .filter(Project::id.eq(pid) & Project::user_id.eq(user.id))
            .exists()
            .await?;
        if !project_exists {
            invalid!(project_id => "Selected project was not found.");
        }
    }

    let mode = input.agent_filter_mode.as_deref().unwrap_or(AGENT_FILTER_ALL);
    if !is_valid_agent_filter_mode(mode) {
        invalid!(agent_filter_mode => "Invalid agent filter mode.");
    }

    let filter_list = match normalize_agent_filter_list(&[input.agent_filter_list.unwrap_or_default()]) {
        Ok(list) => list,
        Err(msg) => invalid!(agent_filter_list => msg),
    };

    // Machine assignments are always enabled (remove row to unassign); project assignments may disable.
    let is_enabled = if input.machine_id.is_some() {
        true
    } else {
        input.is_enabled
    };

    let created = create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: input.mcp_server_id,
        custom_tool_id: input.custom_tool_id,
        machine_id: input.machine_id,
        project_id: input.project_id,
        is_enabled: is_enabled,
        agent_filter_mode: mode,
        agent_filter_list: filter_list,
    })
    .await;

    match created {
        Ok(_) => {}
        Err(err) if db::is_unique_violation(&err) => {
            invalid!(mcp_server_id => "That target is already assigned to this scope.");
        }
        Err(err) => return Err(err),
    }

    let label = if input.custom_tool_id.is_some() {
        "Custom tool assigned."
    } else {
        "MCP server assigned."
    };
    inertia::flash("toast", label)?;
    Ok(Redirect::back())
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_assignment: McpAssignment,
    Valid(input): Valid<UpdateAssignmentInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpAssignmentPolicy::update, &mcp_assignment).await?;

    let mode = input
        .agent_filter_mode
        .as_deref()
        .unwrap_or(&mcp_assignment.agent_filter_mode)
        .to_owned();
    if !is_valid_agent_filter_mode(&mode) {
        invalid!(agent_filter_mode => "Invalid agent filter mode.");
    }

    let filter_list = match input.agent_filter_list {
        Some(raw) => match normalize_agent_filter_list(&[raw]) {
            Ok(list) => list,
            Err(msg) => invalid!(agent_filter_list => msg),
        },
        None => mcp_assignment.agent_filter_list.clone(),
    };

    let is_enabled = if mcp_assignment.machine_id.is_some() {
        true
    } else {
        input.is_enabled.unwrap_or(mcp_assignment.is_enabled)
    };

    update!(mcp_assignment {
        is_enabled: is_enabled,
        agent_filter_mode: &mode,
        agent_filter_list: filter_list,
    })
    .await?;

    inertia::flash("toast", "Assignment updated.")?;
    Ok(Redirect::back())
}

pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    mcp_assignment: McpAssignment,
) -> laravel::Result<Redirect> {
    user.authorize(McpAssignmentPolicy::delete, &mcp_assignment).await?;

    mcp_assignment.delete().await?;
    inertia::flash("toast", "Assignment removed.")?;
    Ok(Redirect::back())
}
