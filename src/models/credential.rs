use laravel::auth::{Access, policy};
use laravel::crypt::Encrypted;
use laravel::db;
use laravel::model::{BelongsTo, Faker, IntoCreate, create, factory, model};
use laravel::time::Timestamp;
use rmcp::transport::auth::StoredCredentials;
use serde::{Deserialize, Serialize};
use url::{Host, Url};

use crate::models::User;

pub const CREDENTIAL_KIND_STATIC_SECRET: &str = "static_secret";
pub const CREDENTIAL_KIND_OAUTH2: &str = "oauth2";

pub const OAUTH_STATUS_DISCONNECTED: &str = "disconnected";
pub const OAUTH_STATUS_CONNECTED: &str = "connected";
pub const OAUTH_STATUS_EXPIRED: &str = "expired";
pub const OAUTH_STATUS_ERROR: &str = "error";

#[derive(Clone, Debug, Serialize, Deserialize, db::Json)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum CredentialPayload {
    StaticSecret { value: String },
    OAuth2 { stored: Option<Box<StoredCredentials>> },
}

impl CredentialPayload {
    pub fn static_secret(value: impl Into<String>) -> Self {
        Self::StaticSecret { value: value.into() }
    }

    pub fn oauth2_empty() -> Self {
        Self::OAuth2 { stored: None }
    }

    pub fn oauth2(stored: StoredCredentials) -> Self {
        Self::OAuth2 {
            stored: Some(Box::new(stored)),
        }
    }

    pub fn static_secret_value(&self) -> Option<&str> {
        match self {
            Self::StaticSecret { value } => Some(value.as_str()),
            Self::OAuth2 { .. } => None,
        }
    }

    pub fn stored_oauth(&self) -> Option<&StoredCredentials> {
        match self {
            Self::OAuth2 { stored } => stored.as_deref(),
            Self::StaticSecret { .. } => None,
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, db::Json)]
#[serde(transparent)]
pub struct HostAllowlist(pub Vec<String>);

impl std::ops::Deref for HostAllowlist {
    type Target = [String];

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl From<Vec<String>> for HostAllowlist {
    fn from(hosts: Vec<String>) -> Self {
        Self(hosts)
    }
}

#[model]
pub struct Credential {
    pub id: u64,
    pub user_id: u64,
    pub name: String,
    pub slug: String,
    pub kind: String,
    #[default]
    pub allowed_hosts: HostAllowlist,
    #[serde(skip)]
    pub secret_payload: Encrypted<CredentialPayload>,
    pub oauth_status: Option<String>,
    pub oauth_expires_at: Option<Timestamp>,
    pub last_refreshed_at: Option<Timestamp>,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
}

pub struct CredentialPolicy;

#[policy]
impl CredentialPolicy {
    pub fn view(user: &User, credential: &Credential) -> Access {
        if user.id == credential.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, credential: &Credential) -> Access {
        Self::view(user, credential)
    }

    pub fn delete(user: &User, credential: &Credential) -> Access {
        Self::view(user, credential)
    }
}

#[factory(Credential)]
pub struct CredentialFactory;

impl CredentialFactory {
    fn definition(fake: &mut Faker) -> impl IntoCreate<Credential> {
        let name = format!("{} Token", fake.unique().word());
        let slug = slugify_credential(&name);
        create!(Credential {
            user_id: 0,
            name,
            slug,
            kind: CREDENTIAL_KIND_STATIC_SECRET,
            allowed_hosts: HostAllowlist(vec!["api.example.com".to_owned()]),
            secret_payload: CredentialPayload::static_secret("secret-test-value"),
        })
    }
}

pub fn slugify_credential(name: &str) -> String {
    let mut slug = String::with_capacity(name.len());
    let mut prev_dash = false;

    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
    }

    let trimmed = slug.trim_matches('-').to_owned();
    if trimmed.is_empty() {
        "credential".to_owned()
    } else {
        trimmed.chars().take(100).collect()
    }
}

/// Validates and normalizes a single host allowlist entry:
/// exact lowercase hostname with optional `:port`, no scheme, no path, no wildcards, no IP literals.
pub fn normalize_allowed_host(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim().to_ascii_lowercase();
    if trimmed.is_empty() {
        return Err("Host entry cannot be empty.".to_owned());
    }
    if trimmed.contains('*') || trimmed.contains("://") || trimmed.contains('/') || trimmed.contains('?') {
        return Err(format!(
            "Invalid host `{raw}`: use an exact hostname with optional `:port` (no scheme, path, or wildcards)."
        ));
    }

    let parsed = Url::parse(&format!("https://{trimmed}"))
        .map_err(|_| format!("Invalid host `{raw}`: must be a valid hostname (optionally with `:port`)."))?;

    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.path() != "/" {
        return Err(format!("Invalid host `{raw}`."));
    }

    let host = match parsed.host() {
        Some(Host::Domain(domain)) => {
            let domain = domain.trim_end_matches('.');
            if domain.is_empty() || domain == "localhost" || domain.ends_with(".localhost") {
                return Err(format!("Host `{raw}` is not allowed."));
            }
            domain.to_ascii_lowercase()
        }
        _ => return Err(format!("Invalid host `{raw}`: IP literals are not allowed.")),
    };

    match parsed.port() {
        Some(443) | None => Ok(host),
        Some(port) => Ok(format!("{host}:{port}")),
    }
}

pub fn normalize_allowed_hosts(entries: &[String]) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    for entry in entries {
        for part in entry.split([',', '\n']) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let normalized = normalize_allowed_host(trimmed)?;
            if !out.contains(&normalized) {
                out.push(normalized);
            }
        }
    }
    Ok(out)
}

/// Checks whether a parsed destination URL matches an allowlist entry
/// (HTTPS-only, exact lowercase host + effective port match).
pub fn url_matches_allowed_hosts(url: &Url, allowed_hosts: &[String]) -> bool {
    if url.scheme() != "https" {
        return false;
    }
    let Some(Host::Domain(domain)) = url.host() else {
        return false;
    };
    let domain = domain.trim_end_matches('.').to_ascii_lowercase();
    let effective_port = url.port_or_known_default().unwrap_or(443);

    let canonical = if effective_port == 443 {
        domain
    } else {
        format!("{domain}:{effective_port}")
    };

    allowed_hosts.iter().any(|allowed| allowed == &canonical)
}
