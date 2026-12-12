use laravel::db;
use laravel::inertia;
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::models::{Machine, McpTool, Project, ToolOverride, User};

#[laravel::input]
#[validate(authenticated)]
pub struct UpsertToolOverrideInput {
    #[serde(default)]
    pub machine_id: Option<u64>,
    #[serde(default)]
    pub project_id: Option<u64>,
    pub mcp_tool_id: u64,
    pub is_enabled: bool,
}

#[laravel::input]
#[validate(authenticated)]
pub struct DeleteToolOverrideInput {
    #[serde(default)]
    pub machine_id: Option<u64>,
    #[serde(default)]
    pub project_id: Option<u64>,
    pub mcp_tool_id: u64,
}

pub async fn upsert(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<UpsertToolOverrideInput>,
) -> laravel::Result<Redirect> {
    if input.machine_id.is_some() == input.project_id.is_some() {
        invalid!(scope => "A tool override must target either a machine or a project.");
    }

    let tool_exists = McpTool::query()
        .filter(McpTool::id.eq(input.mcp_tool_id) & McpTool::user_id.eq(user.id))
        .exists()
        .await?;
    if !tool_exists {
        invalid!(mcp_tool_id => "Selected tool was not found.");
    }

    let uid = user.id as i64;
    let tool_id = input.mcp_tool_id as i64;
    let enabled = input.is_enabled;
    let now: laravel::time::Timestamp = laravel::now().into();

    if let Some(mid) = input.machine_id {
        let exists = Machine::query()
            .filter(Machine::id.eq(mid) & Machine::user_id.eq(user.id))
            .exists()
            .await?;
        if !exists {
            invalid!(machine_id => "Selected machine was not found.");
        }
        let mid_i64 = mid as i64;
        db::query!(
            "INSERT INTO tool_overrides (user_id, machine_id, project_id, mcp_tool_id, is_enabled, created_at, updated_at)
             VALUES ({uid}, {mid_i64}, NULL, {tool_id}, {enabled}, {now}, {now})
             ON CONFLICT (machine_id, mcp_tool_id) DO UPDATE SET is_enabled = excluded.is_enabled, updated_at = excluded.updated_at"
        )
        .insert()
        .await?;
    } else if let Some(pid) = input.project_id {
        let exists = Project::query()
            .filter(Project::id.eq(pid) & Project::user_id.eq(user.id))
            .exists()
            .await?;
        if !exists {
            invalid!(project_id => "Selected project was not found.");
        }
        let pid_i64 = pid as i64;
        db::query!(
            "INSERT INTO tool_overrides (user_id, machine_id, project_id, mcp_tool_id, is_enabled, created_at, updated_at)
             VALUES ({uid}, NULL, {pid_i64}, {tool_id}, {enabled}, {now}, {now})
             ON CONFLICT (project_id, mcp_tool_id) DO UPDATE SET is_enabled = excluded.is_enabled, updated_at = excluded.updated_at"
        )
        .insert()
        .await?;
    }

    inertia::flash("toast", "Tool override saved.")?;
    Ok(Redirect::back())
}

pub async fn destroy(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<DeleteToolOverrideInput>,
) -> laravel::Result<Redirect> {
    if input.machine_id.is_some() == input.project_id.is_some() {
        invalid!(scope => "A tool override must target either a machine or a project.");
    }

    if let Some(mid) = input.machine_id {
        ToolOverride::query()
            .filter(
                ToolOverride::user_id.eq(user.id)
                    & ToolOverride::machine_id.eq(mid)
                    & ToolOverride::mcp_tool_id.eq(input.mcp_tool_id),
            )
            .delete()
            .await?;
    } else if let Some(pid) = input.project_id {
        ToolOverride::query()
            .filter(
                ToolOverride::user_id.eq(user.id)
                    & ToolOverride::project_id.eq(pid)
                    & ToolOverride::mcp_tool_id.eq(input.mcp_tool_id),
            )
            .delete()
            .await?;
    }

    inertia::flash("toast", "Tool override reset to inherited default.")?;
    Ok(Redirect::back())
}
