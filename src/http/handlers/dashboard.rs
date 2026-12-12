use laravel::inertia::{self, Page, props};
use laravel::prelude::*;

use crate::models::{Machine, McpServer, Project, User};

#[laravel::auth::page(home)]
pub async fn show(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .with_count(Machine::tokens)
        .order_by(Machine::created_at.desc())
        .order_by(Machine::id.desc())
        .limit(8)
        .get()
        .await?;

    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::created_at.desc())
        .order_by(Project::id.desc())
        .limit(6)
        .get()
        .await?;

    let mcp_servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::created_at.desc())
        .order_by(McpServer::id.desc())
        .limit(8)
        .get()
        .await?;

    Ok(inertia::render(
        "Dashboard",
        props! {
            "first_name" => user.first_name(),
            "gateway_paused" => user.gateway_paused,
            machines,
            projects,
            mcp_servers,
        },
    ))
}
