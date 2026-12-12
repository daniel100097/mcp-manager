use laravel::cache;
use laravel::inertia;
use laravel::model::{create, update};
use laravel::prelude::*;
use rmcp::transport::auth::{AuthorizationMetadata, AuthorizationRequest, AuthorizationSession};
use serde::{Deserialize, Serialize};
use serde_json::json;
use url::Url;

use crate::config::services::PlatformConfig;
use crate::jobs::SyncMcpToolsJob;
use crate::models::{
    AUTH_MODE_OAUTH2, CREDENTIAL_KIND_OAUTH2, Credential, CredentialPayload, HostAllowlist, McpServer, McpServerPolicy,
    OAUTH_STATUS_DISCONNECTED, OAuthServerConfig, User, slugify_credential,
};
use crate::services::{ssrf, upstream_mcp};

const OAUTH_SESSION_STATE_KEY: &str = "mcp_oauth_pending_state";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PendingOAuthFlow {
    user_id: u64,
    mcp_server_id: u64,
    credential_id: u64,
    metadata: AuthorizationMetadata,
    client_id: String,
    client_secret: Option<String>,
    scopes: Vec<String>,
    use_client_metadata_doc: bool,
}

#[laravel::query]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub iss: Option<String>,
    pub error: Option<String>,
    pub error_description: Option<String>,
}

pub async fn redirect(
    Authenticated(user): Authenticated<User>,
    mut mcp_server: McpServer,
    session: Session,
) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    if mcp_server.auth_mode != AUTH_MODE_OAUTH2 {
        inertia::flash("toast", "Switch this MCP server to OAuth 2.1 authentication first.")?;
        return Ok(Redirect::to(format!("/mcp-servers/{}", mcp_server.id)));
    }

    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    if let Err(err) = ssrf::validate_outbound_url(&mcp_server.endpoint_url, allow_private) {
        inertia::flash("toast", format!("Invalid endpoint URL: {err}"))?;
        return Ok(Redirect::to(format!("/mcp-servers/{}", mcp_server.id)));
    }

    let credential_id = match mcp_server.credential_id {
        Some(id) => id,
        None => {
            let cred = create!(Credential {
                user_id: user.id,
                name: format!("{} OAuth", mcp_server.name),
                slug: slugify_credential(&format!("{}-oauth-{}", mcp_server.slug, mcp_server.id)),
                kind: CREDENTIAL_KIND_OAUTH2,
                allowed_hosts: HostAllowlist::default(),
                secret_payload: CredentialPayload::oauth2_empty(),
                oauth_status: Some(OAUTH_STATUS_DISCONNECTED),
            })
            .await?;
            update!(mcp_server {
                credential_id: Some(cred.id),
            })
            .await?;
            cred.id
        }
    };

    let mut manager = match upstream_mcp::build_authorization_manager(&mcp_server, credential_id, allow_private).await {
        Ok(m) => m,
        Err(err) => {
            inertia::flash("toast", format!("OAuth initialization failed: {err}"))?;
            return Ok(Redirect::to(format!("/mcp-servers/{}", mcp_server.id)));
        }
    };

    let resolution = match manager.resolve_metadata().await {
        Ok(r) => r,
        Err(err) => {
            inertia::flash(
                "toast",
                format!(
                    "OAuth metadata discovery failed: {}",
                    upstream_mcp::strip_url_query_params(&err.to_string())
                ),
            )?;
            return Ok(Redirect::to(format!("/mcp-servers/{}", mcp_server.id)));
        }
    };

    let discovered_metadata = resolution.metadata.clone();
    manager.set_metadata(resolution.metadata);

    let callback_url = upstream_mcp::oauth_callback_url();
    let mut auth_request = AuthorizationRequest::new(&callback_url)
        .with_client_name("mcp-manager")
        .with_application_type("web");

    let mut use_client_metadata_doc = false;
    if let Some(existing) = &mcp_server.oauth_config
        && let Some(client_id) = existing.client_id.as_deref().filter(|s| !s.is_empty())
    {
        auth_request = auth_request.with_preregistered_client(client_id);
        if let Some(secret) = &mcp_server.oauth_client_secret {
            auth_request = auth_request.with_client_secret(secret.as_str());
        }
        if !existing.scopes.is_empty() {
            auth_request = auth_request.with_scopes(existing.scopes.clone());
        }
    } else if let Some(public_base) = ssrf::public_https_base_url(&laravel::config().app.url) {
        let cimd_url = format!("{public_base}/.well-known/mcp-client-metadata.json");
        auth_request = auth_request.with_client_metadata_url(cimd_url);
        use_client_metadata_doc = true;
    }

    let oauth_session = match AuthorizationSession::new(manager, auth_request).await {
        Ok(s) => s,
        Err((_, err)) => {
            inertia::flash(
                "toast",
                format!(
                    "OAuth client registration failed: {}",
                    upstream_mcp::strip_url_query_params(&err.to_string())
                ),
            )?;
            return Ok(Redirect::to(format!("/mcp-servers/{}", mcp_server.id)));
        }
    };

    let parsed_auth_url = Url::parse(&oauth_session.auth_url)
        .map_err(|err| laravel::Error::msg(format!("Invalid authorization URL generated: {err}")))?;
    let state = parsed_auth_url
        .query_pairs()
        .find_map(|(k, v)| (k == "state").then(|| v.into_owned()))
        .ok_or_else(|| laravel::Error::msg("Generated OAuth authorization URL was missing state parameter"))?;

    let (client_id, _) = oauth_session
        .auth_manager
        .get_credentials()
        .await
        .map_err(|err| laravel::Error::msg(err.to_string()))?;

    let scopes = oauth_session.auth_manager.get_current_scopes().await;
    let flow = PendingOAuthFlow {
        user_id: user.id,
        mcp_server_id: mcp_server.id,
        credential_id,
        metadata: discovered_metadata,
        client_id,
        client_secret: mcp_server.oauth_client_secret.as_ref().map(|s| s.as_str().to_owned()),
        scopes,
        use_client_metadata_doc,
    };

    cache::put(&flow_cache_key(&state), &flow, 10.minutes()).await?;
    session.put(OAUTH_SESSION_STATE_KEY, &state);

    Ok(Redirect::to(oauth_session.auth_url))
}

pub async fn callback(
    Authenticated(user): Authenticated<User>,
    session: Session,
    Query(query): Query<OAuthCallbackQuery>,
) -> laravel::Result<Redirect> {
    if let Some(error) = query.error {
        let desc = query.error_description.unwrap_or(error);
        inertia::flash("toast", format!("OAuth authorization denied: {desc}"))?;
        return Ok(Redirect::to("/mcp-servers"));
    }

    let (Some(code), Some(state)) = (query.code.as_deref(), query.state.as_deref()) else {
        inertia::flash("toast", "Missing OAuth callback parameters.")?;
        return Ok(Redirect::to("/mcp-servers"));
    };

    let expected_state: Option<String> = session.pull(OAUTH_SESSION_STATE_KEY);
    if expected_state.as_deref() != Some(state) {
        inertia::flash("toast", "OAuth state mismatch. Please start the connection flow again.")?;
        return Ok(Redirect::to("/mcp-servers"));
    }

    let cache_key = flow_cache_key(state);
    let Some(flow): Option<PendingOAuthFlow> = cache::get(&cache_key).await? else {
        inertia::flash("toast", "OAuth authorization session expired. Please try again.")?;
        return Ok(Redirect::to("/mcp-servers"));
    };
    let _ = cache::forget(&cache_key).await;

    if flow.user_id != user.id {
        inertia::flash("toast", "OAuth session does not belong to your account.")?;
        return Ok(Redirect::to("/mcp-servers"));
    }

    let Some(mut server) =
        McpServer::first_where(McpServer::id.eq(flow.mcp_server_id) & McpServer::user_id.eq(user.id)).await?
    else {
        inertia::flash("toast", "MCP server no longer exists.")?;
        return Ok(Redirect::to("/mcp-servers"));
    };

    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    let mut manager = upstream_mcp::build_authorization_manager(&server, flow.credential_id, allow_private)
        .await
        .map_err(|err| laravel::Error::msg(err.to_string()))?;

    manager.set_metadata(flow.metadata.clone());
    let mut client_cfg =
        rmcp::transport::auth::OAuthClientConfig::new(flow.client_id.clone(), upstream_mcp::oauth_callback_url())
            .with_application_type("web");
    client_cfg.scopes = flow.scopes.clone();
    if let Some(secret) = &flow.client_secret {
        client_cfg = client_cfg.with_client_secret(secret.clone());
    }
    manager
        .configure_client(client_cfg)
        .map_err(|err| laravel::Error::msg(err.to_string()))?;

    if let Err(err) = manager
        .exchange_code_for_token_with_issuer(code, state, query.iss.as_deref())
        .await
    {
        inertia::flash(
            "toast",
            format!(
                "OAuth token exchange failed: {}",
                upstream_mcp::strip_url_query_params(&err.to_string())
            ),
        )?;
        return Ok(Redirect::to(format!("/mcp-servers/{}", server.id)));
    }

    let oauth_config = OAuthServerConfig {
        authorization_endpoint: Some(flow.metadata.authorization_endpoint),
        token_endpoint: Some(flow.metadata.token_endpoint),
        registration_endpoint: flow.metadata.registration_endpoint,
        issuer: flow.metadata.issuer,
        client_id: Some(flow.client_id),
        scopes: manager.get_current_scopes().await,
        resource: Some(server.endpoint_url.clone()),
        use_client_metadata_doc: flow.use_client_metadata_doc,
    };

    update!(server {
        oauth_config: Some(oauth_config),
    })
    .await?;

    upstream_mcp::session_pool().evict_server(server.id).await;

    SyncMcpToolsJob {
        mcp_server_id: server.id,
    }
    .dispatch()
    .await?;

    inertia::flash("toast", "OAuth account connected and tool sync queued.")?;
    Ok(Redirect::to(format!("/mcp-servers/{}", server.id)))
}

/// Public OAuth 2.1 Client ID Metadata Document (SEP-991), served only when `APP_URL` is public HTTPS.
pub async fn client_metadata() -> laravel::Result<Response> {
    let Some(public_base) = ssrf::public_https_base_url(&laravel::config().app.url) else {
        return Err(laravel::abort(404));
    };

    let client_id = format!("{public_base}/.well-known/mcp-client-metadata.json");
    let redirect_uri = format!("{public_base}/mcp-servers/oauth/callback");

    Ok(Response::new(Json(json!({
        "client_id": client_id,
        "client_name": "mcp-manager",
        "client_uri": public_base,
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "web",
    }))))
}

fn flow_cache_key(state: &str) -> String {
    format!("mcp_oauth_flow:{state}")
}
