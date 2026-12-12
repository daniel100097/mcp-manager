use laravel::inertia::{self, Page, props};
use laravel::prelude::*;

use crate::http::handlers::machine_tokens::mcp_endpoint_url;
use crate::models::{Machine, MachinePolicy, MachineToken, Project, User};

#[laravel::query]
pub struct ConnectQuery {
    pub project: Option<String>,
}

pub async fn show(
    Authenticated(user): Authenticated<User>,
    machine: Machine,
    Query(query): Query<ConnectQuery>,
) -> laravel::Result<Page> {
    user.authorize(MachinePolicy::view, &machine).await?;

    let tokens = MachineToken::query()
        .filter(
            MachineToken::machine_id.eq(machine.id)
                & MachineToken::user_id.eq(user.id)
                & MachineToken::revoked_at.is_null(),
        )
        .order_by(MachineToken::created_at.desc())
        .order_by(MachineToken::id.desc())
        .get()
        .await?;

    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::name.asc())
        .order_by(Project::id.asc())
        .get()
        .await?;

    Ok(inertia::render(
        "Machines/Connect",
        props! {
            machine,
            tokens,
            projects,
            "initial_project_key" => query.project,
            "mcp_url" => mcp_endpoint_url(),
        },
    ))
}
