use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};

use crate::http::handlers::machine_tokens::mcp_endpoint_url;
use crate::models::{Machine, MachineToken, Project, ProjectPolicy, User, normalize_project_key};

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

pub async fn show(Authenticated(user): Authenticated<User>, project: Project) -> laravel::Result<Page> {
    user.authorize(ProjectPolicy::view, &project).await?;

    let machines = Machine::query()
        .filter(Machine::user_id.eq(user.id))
        .order_by(Machine::name.asc())
        .order_by(Machine::id.asc())
        .get()
        .await?;

    Ok(inertia::render(
        "Projects/Show",
        props! {
            project,
            machines,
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
