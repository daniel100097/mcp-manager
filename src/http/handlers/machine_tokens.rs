use laravel::crypt::Encrypted;
use laravel::inertia::{self, Page, props};
use laravel::model::update;
use laravel::prelude::*;
use serde::Serialize;

use crate::actions::tokens::{IssueTokenInput, issue_machine_token};
use crate::models::{Machine, MachinePolicy, MachineToken, MachineTokenPolicy, Project, User};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreMachineTokenInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[validate(max_length(64))]
    pub bound_agent_slug: Option<String>,
    pub bound_project_id: Option<u64>,
    #[validate(min_value(1), max_value(3650))]
    pub expires_in_days: Option<u32>,
}

#[derive(Serialize)]
struct CreatedTokenFlash {
    pub id: u64,
    pub machine_id: u64,
    pub machine_name: String,
    pub name: String,
    pub plaintext: String,
    pub bound_agent_slug: Option<String>,
    pub bound_project_key: Option<String>,
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let tokens = MachineToken::query()
        .filter(MachineToken::user_id.eq(user.id))
        .with((MachineToken::machine, MachineToken::bound_project))
        .order_by(MachineToken::created_at.desc())
        .order_by(MachineToken::id.desc())
        .get()
        .await?;

    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .order_by(Machine::name.asc())
        .order_by(Machine::id.asc())
        .get()
        .await?;

    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::name.asc())
        .order_by(Project::id.asc())
        .get()
        .await?;

    Ok(inertia::render(
        "Tokens/Index",
        props! {
            tokens,
            machines,
            projects,
            "mcp_url" => mcp_endpoint_url(),
        },
    ))
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    machine: Machine,
    Valid(input): Valid<StoreMachineTokenInput>,
) -> laravel::Result<Redirect> {
    user.authorize(MachinePolicy::update, &machine).await?;

    let expires_at = input
        .expires_in_days
        .map(|days| (laravel::now() + (days as i64).days()).into());

    let (token, plaintext) = issue_machine_token(
        &user,
        &machine,
        IssueTokenInput {
            name: input.name,
            bound_agent_slug: input.bound_agent_slug,
            bound_project_id: input.bound_project_id,
            expires_at,
        },
    )
    .await?;

    let bound_project_key = match token.bound_project_id {
        Some(project_id) => Project::find(project_id).await?.map(|p| p.project_key),
        None => None,
    };

    inertia::flash(
        "created_token",
        CreatedTokenFlash {
            id: token.id,
            machine_id: machine.id,
            machine_name: machine.name.clone(),
            name: token.name.clone(),
            plaintext,
            bound_agent_slug: token.bound_agent_slug.clone(),
            bound_project_key,
        },
    )?;
    inertia::flash("toast", "Machine token created.")?;

    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, mut token: MachineToken) -> laravel::Result<Redirect> {
    user.authorize(MachineTokenPolicy::delete, &token).await?;

    if token.revoked_at.is_none() {
        update!(token {
            revoked_at: Some(laravel::now()),
            secret: None::<Encrypted<String>>,
        })
        .await?;
    }

    inertia::flash("toast", format!("Token \"{}\" revoked.", token.name))?;

    Ok(Redirect::back())
}

pub fn mcp_endpoint_url() -> String {
    let config = laravel::config();
    let base = config.app.url.trim_end_matches('/');
    format!("{base}/mcp")
}
