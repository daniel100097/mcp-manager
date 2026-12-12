use laravel::cache;
use laravel::inertia;
use laravel::model::{create, update};
use laravel::prelude::*;
use rmcp::transport::auth::{AuthorizationMetadata, OAuthClientConfig};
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
) -> laravel::Result<Response> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    if mcp_server.auth_mode != AUTH_MODE_OAUTH2 {
        inertia::flash("toast", "Switch this MCP server to OAuth 2.1 authentication first.")?;
        return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
    }

    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    if let Err(err) = ssrf::validate_outbound_url(&mcp_server.endpoint_url, allow_private) {
        inertia::flash("toast", format!("Invalid endpoint URL: {err}"))?;
        return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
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
            return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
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
            return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
        }
    };

    let discovered_metadata = resolution.metadata.clone();
    manager.set_metadata(resolution.metadata);

    let callback_url = upstream_mcp::oauth_callback_url();
    let scopes = match &mcp_server.oauth_config {
        Some(cfg) if !cfg.scopes.is_empty() => cfg.scopes.clone(),
        _ => manager.select_initial_scopes(&[]).await,
    };
    let scope_refs: Vec<&str> = scopes.iter().map(String::as_str).collect();

    let supports_cimd = discovered_metadata
        .additional_fields
        .get("client_id_metadata_document_supported")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);

    // Client registration priority per MCP spec:
    // 1. Pre-registered client_id (+ optional encrypted client_secret)
    // 2. Client ID Metadata Document (only when AS advertises support AND APP_URL is public HTTPS)
    // 3. Dynamic Client Registration with application_type = "web" (persisting any returned client_secret encrypted!)
    let mut use_client_metadata_doc = false;
    let client_config = if let Some(existing) = &mcp_server.oauth_config
        && let Some(client_id) = existing.client_id.as_deref().filter(|s| !s.is_empty())
    {
        let mut cfg = OAuthClientConfig::new(client_id, &callback_url).with_application_type("web");
        cfg.scopes = scopes.clone();
        if let Some(secret) = &mcp_server.oauth_client_secret {
            cfg = cfg.with_client_secret(secret.as_str().to_owned());
        }
        if let Err(err) = manager.configure_client(cfg.clone()) {
            inertia::flash("toast", format!("OAuth client configuration failed: {err}"))?;
            return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
        }
        cfg
    } else if supports_cimd && let Some(public_base) = ssrf::public_https_base_url(&laravel::config().app.url) {
        use_client_metadata_doc = true;
        let cimd_url = format!("{public_base}/.well-known/mcp-client-metadata.json");
        let mut cfg = OAuthClientConfig::new(cimd_url, &callback_url).with_application_type("web");
        cfg.scopes = scopes.clone();
        if let Err(err) = manager.configure_client(cfg.clone()) {
            inertia::flash("toast", format!("OAuth client configuration failed: {err}"))?;
            return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
        }
        cfg
    } else {
        // Ensure DCR uses application_type = "web" (default in rmcp is "native").
        let mut init_cfg = OAuthClientConfig::new("pending", &callback_url).with_application_type("web");
        init_cfg.scopes = scopes.clone();
        let _ = manager.configure_client(init_cfg);

        match manager.register_client("mcp-manager", &callback_url, &scope_refs).await {
            Ok(cfg) => {
                // Persist any confidential DCR client_secret encrypted on mcp_server (never in plaintext cache).
                if let Some(dcr_secret) = cfg.client_secret.as_deref().filter(|s| !s.is_empty()) {
                    update!(mcp_server {
                        oauth_client_secret: dcr_secret,
                    })
                    .await?;
                }
                cfg
            }
            Err(err) => {
                inertia::flash(
                    "toast",
                    format!(
                        "OAuth dynamic client registration failed: {}",
                        upstream_mcp::strip_url_query_params(&err.to_string())
                    ),
                )?;
                return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
            }
        }
    };

    let auth_url = match manager.get_authorization_url(&scope_refs).await {
        Ok(url) => url,
        Err(err) => {
            inertia::flash(
                "toast",
                format!(
                    "OAuth authorization URL failed: {}",
                    upstream_mcp::strip_url_query_params(&err.to_string())
                ),
            )?;
            return Ok(Response::new(Redirect::to(format!("/mcp-servers/{}", mcp_server.id))));
        }
    };

    let parsed_auth_url = Url::parse(&auth_url)
        .map_err(|err| laravel::Error::msg(format!("Invalid authorization URL generated: {err}")))?;
    let state = parsed_auth_url
        .query_pairs()
        .find_map(|(k, v)| (k == "state").then(|| v.into_owned()))
        .ok_or_else(|| laravel::Error::msg("Generated OAuth authorization URL was missing state parameter"))?;

    let flow = PendingOAuthFlow {
        user_id: user.id,
        mcp_server_id: mcp_server.id,
        credential_id,
        metadata: discovered_metadata,
        client_id: client_config.client_id,
        scopes,
        use_client_metadata_doc,
    };

    cache::put(&flow_cache_key(&state), &flow, 10.minutes()).await?;
    session.put(OAUTH_SESSION_STATE_KEY, &state);

    Ok(Response::new(inertia::location(auth_url)?))
}

pub async fn callback(
    Authenticated(user): Authenticated<User>,
    session: Session,
    Query(query): Query<OAuthCallbackQuery>,
) -> laravel::Result<Redirect> {
    // Check `state` against session BEFORE consuming it or showing any error text
    // so cross-site forged callbacks cannot cancel real flows or spoof toast text.
    let Some(state) = query.state.as_deref() else {
        inertia::flash("toast", "Missing OAuth callback state.")?;
        return Ok(Redirect::to("/mcp-servers"));
    };

    let expected_state: Option<String> = session.get(OAUTH_SESSION_STATE_KEY);
    if expected_state.as_deref() != Some(state) {
        inertia::flash("toast", "OAuth state mismatch. Please start the connection flow again.")?;
        return Ok(Redirect::to("/mcp-servers"));
    }
    session.forget(OAUTH_SESSION_STATE_KEY);

    if query.error.is_some() {
        inertia::flash("toast", "OAuth authorization was denied or failed.")?;
        return Ok(Redirect::to("/mcp-servers"));
    }

    let Some(code) = query.code.as_deref() else {
        inertia::flash("toast", "Missing OAuth authorization code.")?;
        return Ok(Redirect::to("/mcp-servers"));
    };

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

    if server.auth_mode != AUTH_MODE_OAUTH2 || server.credential_id != Some(flow.credential_id) {
        inertia::flash(
            "toast",
            "MCP server OAuth configuration changed during authorization. Please try again.",
        )?;
        return Ok(Redirect::to(format!("/mcp-servers/{}", server.id)));
    }

    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    let mut manager = upstream_mcp::build_authorization_manager(&server, flow.credential_id, allow_private)
        .await
        .map_err(|err| laravel::Error::msg(err.to_string()))?;

    // Re-run resolve_metadata() so rmcp populates `discovered_resource` identically to authorize (M4).
    let _ = manager.resolve_metadata().await;
    manager.set_metadata(flow.metadata.clone());

    let mut client_cfg =
        OAuthClientConfig::new(flow.client_id.clone(), upstream_mcp::oauth_callback_url()).with_application_type("web");
    client_cfg.scopes = flow.scopes.clone();
    // Re-read encrypted client_secret from DB row rather than caching plaintext secret.
    if let Some(secret) = &server.oauth_client_secret {
        client_cfg = client_cfg.with_client_secret(secret.as_str().to_owned());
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
        resource: None,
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
