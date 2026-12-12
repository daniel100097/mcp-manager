use laravel::auth::{Access, policy};
use laravel::crypt::Encrypted;
use laravel::model::{BelongsTo, Faker, HasMany, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use rand::RngExt;
use sha2::{Digest, Sha256};

use crate::models::{Project, User};

const BASE62: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

#[model]
pub struct Machine {
    pub id: u64,
    pub user_id: u64,
    pub name: String,
    pub slug: String,
    pub description: Option<String>,
    #[default]
    pub allow_project_auto_discovery: bool,
    #[default]
    pub is_enabled: bool,
    pub last_seen_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[has_many]
    pub tokens: HasMany<MachineToken>,
}

pub struct MachinePolicy;

#[policy]
impl MachinePolicy {
    pub fn view(user: &User, machine: &Machine) -> Access {
        if user.id == machine.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, machine: &Machine) -> Access {
        if user.id == machine.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn delete(user: &User, machine: &Machine) -> Access {
        if user.id == machine.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}

#[factory(Machine)]
pub struct MachineFactory;

impl MachineFactory {
    fn definition(_fake: &mut Faker) -> impl IntoCreate<Machine> {
        let num: u32 = rand::rng().random_range(1000..999_999);
        let name = format!("Machine {num}");
        let slug = slugify_machine(&name);

        create!(Machine {
            user: User::factory(),
            name,
            slug,
        })
    }
}

#[model]
pub struct MachineToken {
    pub id: u64,
    pub user_id: u64,
    pub machine_id: u64,
    pub name: String,
    pub token_prefix: String,
    #[serde(skip)]
    pub token_hash: String,
    #[serde(skip)]
    pub secret: Option<Encrypted<String>>,
    pub bound_agent_slug: Option<String>,
    pub bound_project_id: Option<u64>,
    pub last_used_at: Option<Timestamp>,
    pub last_used_ip: Option<String>,
    pub expires_at: Option<Timestamp>,
    pub revoked_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub machine: BelongsTo<Machine>,
    #[belongs_to(foreign_key = "bound_project_id")]
    pub bound_project: BelongsTo<Option<Project>>,
}

impl MachineToken {
    pub fn is_active(&self, now: Timestamp) -> bool {
        if self.revoked_at.is_some() {
            return false;
        }

        if let Some(expires_at) = self.expires_at
            && expires_at <= now
        {
            return false;
        }

        true
    }
}

pub struct MachineTokenPolicy;

#[policy]
impl MachineTokenPolicy {
    pub fn view(user: &User, token: &MachineToken) -> Access {
        if user.id == token.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn delete(user: &User, token: &MachineToken) -> Access {
        if user.id == token.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }
}

pub struct GeneratedToken {
    pub plaintext: String,
    pub prefix: String,
    pub hash: String,
}

pub fn generate_machine_token() -> GeneratedToken {
    let mut rng = rand::rng();
    let mut suffix = String::with_capacity(32);

    for _ in 0..32 {
        let idx = rng.random_range(0..BASE62.len());
        suffix.push(BASE62[idx] as char);
    }

    let plaintext = format!("mcpm_mt_{suffix}");
    let prefix = plaintext.chars().take(12).collect();
    let hash = hash_token(&plaintext);

    GeneratedToken {
        plaintext,
        prefix,
        hash,
    }
}

pub fn hash_token(token: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(token.as_bytes());
    hex::encode(hasher.finalize())
}

pub fn slugify_machine(input: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;

    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }

    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "machine".to_owned()
    } else {
        trimmed.chars().take(100).collect()
    }
}

pub fn normalize_agent_slug(input: &str) -> Option<String> {
    let mut out = String::new();
    let mut last_dash = false;

    for ch in input.trim().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
            last_dash = false;
        } else if (ch == '-' || ch == '_' || ch == ' ') && !last_dash && !out.is_empty() {
            out.push('-');
            last_dash = true;
        }
    }

    let trimmed = out.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.chars().take(64).collect())
    }
}
