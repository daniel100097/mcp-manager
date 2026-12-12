use laravel::config::Section;

#[derive(Debug, Clone, Section)]
pub struct Sentry {
    #[env("SENTRY_DSN")]
    pub dsn: Option<String>,
}

#[derive(Debug, Clone, Section)]
pub struct PlatformConfig {
    #[env("TRUSTED_PROXIES", default = "")]
    pub trusted_proxies: String,

    #[env("ALLOW_REGISTRATION", default = true)]
    pub allow_registration: bool,

    #[env("ALLOWED_REGISTRATION_DOMAINS", default = "")]
    pub allowed_registration_domains: String,

    #[env("MCP_REQUIRE_2026", default = false)]
    pub mcp_require_2026: bool,

    #[env("ALLOW_PRIVATE_UPSTREAM_URLS", default = false)]
    pub allow_private_upstream_urls: bool,

    #[env("AUDIT_LOG_RETENTION_DAYS", default = 90)]
    pub audit_log_retention_days: u32,
}

impl PlatformConfig {
    pub fn trusted_proxy_list(&self) -> Vec<String> {
        self.trusted_proxies
            .split(',')
            .map(str::trim)
            .filter(|entry| !entry.is_empty())
            .map(ToOwned::to_owned)
            .collect()
    }

    pub fn is_email_domain_allowed(&self, email: &str) -> bool {
        let domains: Vec<String> = self
            .allowed_registration_domains
            .split(',')
            .map(|d| d.trim().to_ascii_lowercase())
            .filter(|d| !d.is_empty())
            .collect();

        if domains.is_empty() {
            return true;
        }

        let Some((_, domain)) = email.rsplit_once('@') else {
            return false;
        };

        let domain = domain.to_ascii_lowercase();
        domains.iter().any(|allowed| allowed == &domain)
    }

    pub fn is_registration_allowed_for(&self, email: &str) -> bool {
        self.allow_registration && self.is_email_domain_allowed(email)
    }
}

#[derive(Debug, Clone, Section)]
pub struct OidcConfig {
    #[env("OIDC_DISPLAY_NAME", default = "SSO")]
    pub display_name: String,

    #[env("OIDC_ISSUER_URL", default = "")]
    pub issuer_url: String,

    #[env("OIDC_AUTHORIZE_URL", default = "")]
    pub authorize_url: String,

    #[env("OIDC_TOKEN_URL", default = "")]
    pub token_url: String,

    #[env("OIDC_USERINFO_URL", default = "")]
    pub userinfo_url: String,

    #[env("OIDC_CLIENT_ID", default = "")]
    pub client_id: String,

    #[env("OIDC_CLIENT_SECRET", default = "")]
    pub client_secret: String,
}

impl OidcConfig {
    pub fn is_configured(&self) -> bool {
        !self.issuer_url.trim().is_empty()
            && !self.authorize_url.trim().is_empty()
            && !self.token_url.trim().is_empty()
            && !self.userinfo_url.trim().is_empty()
            && !self.client_id.trim().is_empty()
            && !self.client_secret.trim().is_empty()
    }

    pub fn normalized_issuer(&self) -> String {
        let trimmed = self.issuer_url.trim().trim_end_matches('/');
        if let Ok(mut parsed) = url::Url::parse(trimmed) {
            let _ = parsed.set_host(parsed.host_str().map(|h| h.to_ascii_lowercase()).as_deref());
            parsed.as_str().trim_end_matches('/').to_owned()
        } else {
            trimmed.to_ascii_lowercase()
        }
    }
}

#[derive(Debug, Clone, Section)]
pub struct SocialProvidersConfig {
    #[env("GOOGLE_CLIENT_ID", default = "")]
    pub google_client_id: String,
    #[env("GOOGLE_CLIENT_SECRET", default = "")]
    pub google_client_secret: String,

    #[env("GITHUB_CLIENT_ID", default = "")]
    pub github_client_id: String,
    #[env("GITHUB_CLIENT_SECRET", default = "")]
    pub github_client_secret: String,

    #[env("MICROSOFT_CLIENT_ID", default = "")]
    pub microsoft_client_id: String,
    #[env("MICROSOFT_CLIENT_SECRET", default = "")]
    pub microsoft_client_secret: String,
}
