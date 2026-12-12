use laravel::db;
use laravel::inertia;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::models::{CustomTool, Machine, McpAssignment, McpAssignmentPolicy, McpServer, Project, User};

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
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateAssignmentInput {
    pub is_enabled: bool,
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

    let created = create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: input.mcp_server_id,
        custom_tool_id: input.custom_tool_id,
        machine_id: input.machine_id,
        project_id: input.project_id,
        is_enabled: true,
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

    // Only a project assignment can be switched off, to keep a machine-wide server out of that project...
    laravel::abort_unless(mcp_assignment.project_id.is_some(), 404)?;

    update!(mcp_assignment {
        is_enabled: input.is_enabled,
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
