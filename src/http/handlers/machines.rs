use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::Sometimes;

use crate::models::{
    CustomTool, Machine, MachinePolicy, MachineToken, McpAssignment, McpServer, McpTool, Project, ToolOverride, User,
    normalize_agent_slug, slugify_machine,
};
use crate::services::policy::{self, PolicyInput};

#[laravel::query]
pub struct MachineShowQuery {
    pub agent: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct StoreMachineInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[validate(max_length(500))]
    pub description: Option<String>,
    #[serde(default = "default_true")]
    pub allow_project_auto_discovery: bool,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateMachineInput {
    #[validate(max_length(120))]
    pub name: Sometimes<String>,
    #[validate(max_length(500))]
    pub description: Sometimes<Option<String>>,
    pub allow_project_auto_discovery: Sometimes<bool>,
    pub is_enabled: Sometimes<bool>,
}

fn default_true() -> bool {
    true
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .with_count(Machine::tokens)
        .order_by(Machine::created_at.desc())
        .order_by(Machine::id.desc())
        .get()
        .await?;

    Ok(inertia::render("Machines/Index", props! { machines }))
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreMachineInput>,
) -> laravel::Result<Redirect> {
    let slug = unique_machine_slug(user.id, &input.name).await?;

    let machine = create!(Machine {
        user_id: user.id,
        name: &input.name,
        slug,
        description: input.description,
        allow_project_auto_discovery: input.allow_project_auto_discovery,
    })
    .await?;

    inertia::flash("toast", format!("Machine \"{}\" created.", machine.name))?;

    Ok(redirect!(show, &machine))
}

pub async fn show(
    Authenticated(user): Authenticated<User>,
    machine: Machine,
    Query(query): Query<MachineShowQuery>,
) -> laravel::Result<Page> {
    user.authorize(MachinePolicy::view, &machine).await?;

    let tokens = MachineToken::query()
        .filter(MachineToken::machine_id.eq(machine.id) & MachineToken::user_id.eq(user.id))
        .with(MachineToken::bound_project)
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

    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(user.id) & McpAssignment::machine_id.eq(machine.id))
        .order_by(McpAssignment::id.asc())
        .get()
        .await?;

    let mcp_servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::name.asc())
        .get()
        .await?;

    let custom_tools: Vec<serde_json::Value> = CustomTool::query()
        .filter(CustomTool::user_id.eq(user.id))
        .order_by(CustomTool::name.asc())
        .get()
        .await?
        .into_iter()
        .map(|t| {
            serde_json::json!({
                "id": t.id,
                "name": t.name,
                "slug": t.slug,
                "exposed_name": t.exposed_name,
                "is_enabled": t.is_enabled,
            })
        })
        .collect();

    let mcp_tools = McpTool::query()
        .filter(McpTool::user_id.eq(user.id) & McpTool::is_removed_upstream.eq(false))
        .order_by(McpTool::exposed_name.asc())
        .get()
        .await?;

    let tool_overrides = ToolOverride::query()
        .filter(ToolOverride::user_id.eq(user.id) & ToolOverride::machine_id.eq(machine.id))
        .get()
        .await?;

    let preview_agent = query
        .agent
        .as_deref()
        .and_then(normalize_agent_slug)
        .unwrap_or_else(|| "claude-code".to_owned());

    let effective_tools = policy::resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: None,
        agent_slug: preview_agent.clone(),
    })
    .await?;

    Ok(inertia::render(
        "Machines/Show",
        props! {
            machine,
            tokens,
            projects,
            assignments,
            mcp_servers,
            custom_tools,
            mcp_tools,
            tool_overrides,
            effective_tools,
            preview_agent,
        },
    ))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut machine: Machine,
    Valid(input): Valid<UpdateMachineInput>,
) -> laravel::Result<Redirect> {
    user.authorize(MachinePolicy::update, &machine).await?;

    let name = match input.name {
        Sometimes::Present(value) if !value.trim().is_empty() => value,
        _ => machine.name.clone(),
    };
    let description = match input.description {
        Sometimes::Present(value) => value,
        Sometimes::Missing => machine.description.clone(),
    };
    let allow_project_auto_discovery = match input.allow_project_auto_discovery {
        Sometimes::Present(value) => value,
        Sometimes::Missing => machine.allow_project_auto_discovery,
    };
    let is_enabled = match input.is_enabled {
        Sometimes::Present(value) => value,
        Sometimes::Missing => machine.is_enabled,
    };

    update!(machine {
        name,
        description,
        allow_project_auto_discovery,
        is_enabled,
    })
    .await?;

    inertia::flash("toast", "Machine updated.")?;

    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, machine: Machine) -> laravel::Result<Redirect> {
    user.authorize(MachinePolicy::delete, &machine).await?;

    let name = machine.name.clone();
    machine.delete().await?;

    inertia::flash("toast", format!("Machine \"{name}\" deleted."))?;

    Ok(redirect!(index))
}

async fn unique_machine_slug(user_id: u64, name: &str) -> laravel::Result<String> {
    let base = slugify_machine(name);
    let mut candidate = base.clone();
    let mut suffix = 2u32;

    while Machine::query()
        .filter(Machine::user_id.eq(user_id) & Machine::slug.eq(&candidate))
        .exists()
        .await?
    {
        candidate = format!("{base}-{suffix}");
        suffix += 1;
    }

    Ok(candidate)
}
