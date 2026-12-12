use laravel::auth::{Access, policy};
use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use rand::RngExt;

use crate::models::User;

#[model]
pub struct Project {
    pub id: u64,
    pub user_id: u64,
    pub project_key: String,
    pub name: String,
    pub path_hint: Option<String>,
    #[default]
    pub auto_discovered: bool,
    pub first_seen_at: Option<Timestamp>,
    pub last_seen_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

pub struct ProjectPolicy;

#[policy]
impl ProjectPolicy {
    pub fn view(user: &User, project: &Project) -> Access {
        if user.id == project.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, project: &Project) -> Access {
        if user.id == project.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn delete(user: &User, project: &Project) -> Access {
        if user.id == project.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}

#[factory(Project)]
pub struct ProjectFactory;

impl ProjectFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<Project> {
        let num: u32 = rand::rng().random_range(1000..999_999);

        create!(Project {
            user: User::factory(),
            project_key: format!("project-{num}"),
            name: format!("Project {num}"),
        })
    }
}

pub fn normalize_project_key(raw: &str) -> Option<String> {
    let key = raw.trim().to_ascii_lowercase();

    if key.is_empty() || key.len() > 128 {
        return None;
    }

    if !key
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
    {
        return None;
    }

    Some(key)
}
