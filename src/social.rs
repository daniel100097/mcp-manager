use laravel::auth::social::{self, Driver, Profile, Provider, Tokens};
use serde::Serialize;

use crate::config::services::{OidcConfig, SocialProvidersConfig};

#[derive(Debug, Clone, Serialize)]
pub struct SsoProviderOption {
    pub id: String,
    pub label: String,
}

pub struct OidcSso {
    pub authorize_url: String,
    pub token_url: String,
    pub userinfo_url: String,
}

impl Driver for OidcSso {
    fn authorize_url(&self) -> String {
        self.authorize_url.clone()
    }

    fn token_url(&self) -> String {
        self.token_url.clone()
    }

    fn scopes(&self) -> &[&str] {
        &["openid", "profile", "email"]
    }

    async fn user(&self, tokens: &Tokens<'_>) -> Result<Profile, social::Error> {
        tokens.user_info(&self.userinfo_url).await
    }
}

pub fn configured_providers() -> Vec<SsoProviderOption> {
    let config = laravel::config();
    let social_cfg = config.section::<SocialProvidersConfig>();
    let oidc_cfg = config.section::<OidcConfig>();

    let mut providers = Vec::new();

    if !social_cfg.google_client_id.trim().is_empty() && !social_cfg.google_client_secret.trim().is_empty() {
        providers.push(SsoProviderOption {
            id: "google".to_owned(),
            label: "Google".to_owned(),
        });
    }

    if !social_cfg.github_client_id.trim().is_empty() && !social_cfg.github_client_secret.trim().is_empty() {
        providers.push(SsoProviderOption {
            id: "github".to_owned(),
            label: "GitHub".to_owned(),
        });
    }

    if !social_cfg.microsoft_client_id.trim().is_empty() && !social_cfg.microsoft_client_secret.trim().is_empty() {
        providers.push(SsoProviderOption {
            id: "microsoft".to_owned(),
            label: "Microsoft".to_owned(),
        });
    }

    if oidc_cfg.is_configured() {
        providers.push(SsoProviderOption {
            id: "oidc".to_owned(),
            label: oidc_cfg.display_name.clone(),
        });
    }

    providers
}

pub fn storage_provider_key(provider: &Provider) -> String {
    let name = provider.as_str();

    if name == "oidc" {
        let issuer = laravel::config().section::<OidcConfig>().normalized_issuer();
        if !issuer.is_empty() {
            return format!("oidc:{issuer}");
        }
    }

    name.to_owned()
}
