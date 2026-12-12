use laravel::auth::{Access, Authenticatable, RememberToken, policy};
use laravel::hash::PasswordHash;
use laravel::model::{BelongsTo, Faker, HasMany, IntoCreate, create, factory, model};
use laravel::time::Timestamp;

use crate::models::{Credential, CustomTool, Machine, McpServer, Project};

#[model]
#[derive(Authenticatable)]
pub struct User {
    pub id: u64,
    pub name: String,
    pub email: String,
    pub email_verified_at: Option<Timestamp>,
    #[serde(skip)]
    pub password: Option<PasswordHash>,
    #[serde(skip)]
    pub remember_token: Option<RememberToken>,
    #[default]
    pub gateway_paused: bool,
    /// Whether agents get the built-in tools that change this account's mcp-manager setup.
    #[default]
    pub agent_management_enabled: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[has_many]
    pub identities: HasMany<UserIdentity>,
    #[has_many]
    pub machines: HasMany<Machine>,
    #[has_many]
    pub projects: HasMany<Project>,
    #[has_many]
    pub credentials: HasMany<Credential>,
    #[has_many]
    pub mcp_servers: HasMany<McpServer>,
    #[has_many]
    pub custom_tools: HasMany<CustomTool>,
}

impl User {
    pub fn has_password(&self) -> bool {
        self.password.is_some()
    }

    pub fn first_name(&self) -> &str {
        self.name
            .split_whitespace()
            .next()
            .filter(|part| !part.is_empty())
            .unwrap_or(&self.name)
    }
}

#[factory(User)]
pub struct UserFactory;

impl UserFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<User> {
        create!(User {
            name: fake.name(),
            email: fake.unique().email(),
            email_verified_at: laravel::now(),
            password: "password",
        })
    }

    pub fn unverified(self) -> Self {
        self.state(|user, _| user.email_verified_at(None::<Timestamp>))
    }

    pub fn without_password(self) -> Self {
        self.state(|user, _| user.password(None::<PasswordHash>))
    }
}

#[model]
pub struct UserIdentity {
    pub id: u64,
    pub user_id: u64,
    pub provider: String,
    pub provider_subject: String,
    pub provider_email: Option<String>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

pub struct UserIdentityPolicy;

#[policy]
impl UserIdentityPolicy {
    pub fn delete(user: &User, identity: &UserIdentity) -> Access {
        if user.id == identity.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}
