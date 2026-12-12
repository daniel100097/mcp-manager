use laravel::model::create;
use laravel::time::Timestamp;
use laravel::validation::invalid;

use crate::models::{Machine, MachineToken, Project, User, generate_machine_token, normalize_agent_slug};

pub struct IssueTokenInput {
    pub name: String,
    pub bound_agent_slug: Option<String>,
    pub bound_project_id: Option<u64>,
    pub expires_at: Option<Timestamp>,
}

pub async fn issue_machine_token(
    user: &User,
    machine: &Machine,
    input: IssueTokenInput,
) -> laravel::Result<(MachineToken, String)> {
    if let Some(project_id) = input.bound_project_id {
        let owns_project = Project::query()
            .filter(Project::id.eq(project_id) & Project::user_id.eq(user.id))
            .exists()
            .await?;

        if !owns_project {
            invalid!(bound_project_id => "The selected project was not found.");
        }
    }

    let bound_agent_slug = match input.bound_agent_slug.as_deref() {
        Some(raw) => match normalize_agent_slug(raw) {
            Some(slug) => Some(slug),
            None => invalid!(bound_agent_slug => "Enter a valid agent identifier."),
        },
        None => None,
    };

    let generated = generate_machine_token();

    let token = create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: input.name,
        token_prefix: generated.prefix,
        token_hash: generated.hash,
        secret: &generated.plaintext,
        bound_agent_slug,
        bound_project_id: input.bound_project_id,
        expires_at: input.expires_at,
    })
    .await?;

    Ok((token, generated.plaintext))
}
