use laravel::inertia::{self, Page, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::{ActivityLog, ActivityLogPolicy, Machine, McpServer, Project, User};

#[laravel::query]
pub struct ActivityFilterQuery {
    pub source: Option<String>,
    pub status: Option<String>,
    pub agent: Option<String>,
    pub machine_id: Option<i64>,
    pub project_id: Option<i64>,
    pub server: Option<String>,
    pub tool: Option<String>,
}

pub async fn index(
    Authenticated(user): Authenticated<User>,
    Query(filter): Query<ActivityFilterQuery>,
) -> laravel::Result<Page> {
    let mut query = ActivityLog::query().filter(ActivityLog::user_id.eq(user.id as i64));

    if let Some(source) = filter.source.as_deref().filter(|s| !s.is_empty()) {
        query = query.filter(ActivityLog::source.eq(source));
    }
    if let Some(status) = filter.status.as_deref().filter(|s| !s.is_empty()) {
        query = query.filter(ActivityLog::status.eq(status));
    }
    if let Some(agent) = filter.agent.as_deref().filter(|s| !s.is_empty()) {
        query = query.filter(ActivityLog::agent_slug.eq(agent));
    }
    if let Some(machine_id) = filter.machine_id {
        query = query.filter(ActivityLog::machine_id.eq(machine_id));
    }
    if let Some(project_id) = filter.project_id {
        query = query.filter(ActivityLog::project_id.eq(project_id));
    }
    if let Some(server) = filter.server.as_deref().filter(|s| !s.is_empty()) {
        query = query.filter(ActivityLog::server_slug.eq(server));
    }
    if let Some(tool) = filter.tool.as_deref().filter(|s| !s.is_empty()) {
        query = query.filter(ActivityLog::tool_name.eq(tool));
    }

    let logs = query
        .order_by(ActivityLog::created_at.desc())
        .order_by(ActivityLog::id.desc())
        .limit(100)
        .get()
        .await?;

    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .order_by(Machine::name.asc())
        .get()
        .await?;
    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::name.asc())
        .get()
        .await?;
    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::name.asc())
        .get()
        .await?;

    Ok(inertia::render(
        "Activity/Index",
        props! {
            logs,
            machines,
            projects,
            servers,
            "filters" => json!({
                "source": filter.source,
                "status": filter.status,
                "agent": filter.agent,
                "machine_id": filter.machine_id,
                "project_id": filter.project_id,
                "server": filter.server,
                "tool": filter.tool,
            }),
        },
    ))
}

pub async fn show(Authenticated(user): Authenticated<User>, activity_log: ActivityLog) -> laravel::Result<Page> {
    user.authorize(ActivityLogPolicy::view, &activity_log).await?;

    Ok(inertia::render(
        "Activity/Show",
        props! {
            "log" => activity_log,
        },
    ))
}
