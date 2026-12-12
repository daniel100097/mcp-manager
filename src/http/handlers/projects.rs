use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};

use crate::http::handlers::machine_tokens::mcp_endpoint_url;
use crate::models::{
    CustomTool, Machine, MachineToken, McpAssignment, McpServer, McpTool, Project, ProjectPolicy, ToolOverride, User,
    normalize_agent_slug, normalize_project_key,
};
use crate::services::policy::{self, PolicyInput};

#[laravel::query]
pub struct ProjectShowQuery {
    pub machine_id: Option<u64>,
    pub agent: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct StoreProjectInput {
    #[validate(required, max_length(160))]
    pub name: String,
    #[validate(required, max_length(128))]
    pub project_key: String,
    #[validate(max_length(512))]
    pub path_hint: Option<String>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateProjectInput {
    #[validate(max_length(160))]
    pub name: Sometimes<String>,
    #[validate(max_length(512))]
    pub path_hint: Sometimes<Option<String>>,
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let projects = Project::query()
        .filter(Project::user_id.eq(user.id))
        .order_by(Project::created_at.desc())
        .order_by(Project::id.desc())
        .get()
        .await?;

    Ok(inertia::render("Projects/Index", props! { projects }))
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreProjectInput>,
) -> laravel::Result<Redirect> {
    let Some(project_key) = normalize_project_key(&input.project_key) else {
        invalid!(project_key => "Use 1–128 characters: letters, numbers, dots, underscores, or hyphens.");
    };

    let duplicate = Project::query()
        .filter(Project::user_id.eq(user.id) & Project::project_key.eq(&project_key))
        .exists()
        .await?;

    if duplicate {
        invalid!(project_key => "You already have a project with this key.");
    }

    let project = create!(Project {
        user_id: user.id,
        project_key,
        name: &input.name,
        path_hint: input.path_hint,
        auto_discovered: false,
    })
    .await?;

    inertia::flash("toast", format!("Project \"{}\" created.", project.name))?;

    Ok(redirect!(show, &project))
}

pub async fn show(
    Authenticated(user): Authenticated<User>,
    project: Project,
    Query(query): Query<ProjectShowQuery>,
) -> laravel::Result<Page> {
    user.authorize(ProjectPolicy::view, &project).await?;

    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .order_by(Machine::name.asc())
        .order_by(Machine::id.asc())
        .get()
        .await?;

    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(user.id) & McpAssignment::project_id.eq(project.id))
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
        .filter(ToolOverride::user_id.eq(user.id) & ToolOverride::project_id.eq(project.id))
        .get()
        .await?;

    let preview_agent = query
        .agent
        .as_deref()
        .and_then(normalize_agent_slug)
        .unwrap_or_else(|| "claude-code".to_owned());

    let preview_machine_id = query
        .machine_id
        .filter(|id| machines.iter().any(|m| m.id == *id))
        .or_else(|| machines.first().map(|m| m.id));

    let effective_tools = if let Some(mid) = preview_machine_id {
        policy::resolve_effective_tools(&PolicyInput {
            user_id: user.id,
            machine_id: mid,
            project_id: Some(project.id),
            agent_slug: preview_agent.clone(),
        })
        .await?
    } else {
        Vec::new()
    };

    Ok(inertia::render(
        "Projects/Show",
        props! {
            project,
            machines,
            assignments,
            mcp_servers,
            custom_tools,
            mcp_tools,
            tool_overrides,
            effective_tools,
            preview_agent,
            preview_machine_id,
            "mcp_url" => mcp_endpoint_url(),
        },
    ))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut project: Project,
    Valid(input): Valid<UpdateProjectInput>,
) -> laravel::Result<Redirect> {
    user.authorize(ProjectPolicy::update, &project).await?;

    let name = match input.name {
        Sometimes::Present(value) if !value.trim().is_empty() => value,
        _ => project.name.clone(),
    };
    let path_hint = match input.path_hint {
        Sometimes::Present(value) => value,
        Sometimes::Missing => project.path_hint.clone(),
    };

    update!(project { name, path_hint }).await?;

    inertia::flash("toast", "Project updated.")?;

    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, project: Project) -> laravel::Result<Redirect> {
    user.authorize(ProjectPolicy::delete, &project).await?;

    let name = project.name.clone();
    let project_id = project.id;
    let user_id = user.id;

    db::transaction(async |_tx| {
        // Revoke any tokens locked to this project before clearing bound_project_id
        // so deleting a project never widens a restricted token into an unrestricted one.
        update!(
            MachineToken::query().filter(
                MachineToken::user_id.eq(user_id) & MachineToken::bound_project_id.eq(project_id)
            ) {
                revoked_at: Some(laravel::now()),
                bound_project_id: None::<u64>,
            }
        )
        .await?;

        project.delete().await?;

        Ok(())
    })
    .await?;

    inertia::flash("toast", format!("Project \"{name}\" deleted."))?;

    Ok(redirect!(index))
}
