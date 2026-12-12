use std::collections::{BTreeMap, HashMap};

use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

use crate::config::services::PlatformConfig;
use crate::jobs::SyncMcpToolsJob;
use crate::models::{
    AUTH_MODE_BEARER_TOKEN, AUTH_MODE_CUSTOM_HEADER, AUTH_MODE_NONE, AUTH_MODE_OAUTH2, AUTH_MODE_QUERY_PARAM,
    AuthInjectionConfig, CREDENTIAL_KIND_OAUTH2, CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload,
    HostAllowlist, McpServer, McpServerPolicy, McpTool, NEW_TOOLS_ENABLE_ALL, OAUTH_STATUS_DISCONNECTED,
    SYNC_STATUS_AUTH_REQUIRED, SYNC_STATUS_PENDING, User, is_valid_auth_mode, is_valid_new_tools_mode,
    normalize_server_slug, slugify_credential,
};
use crate::services::{ssrf, upstream_mcp};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreMcpServerInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[validate(required, max_length(1024))]
    pub endpoint_url: String,
    #[validate(required)]
    pub auth_mode: String,
    #[serde(default)]
    pub credential_id: Option<u64>,
    #[serde(default)]
    pub header_name: Option<String>,
    #[serde(default)]
    pub scheme: Option<String>,
    #[serde(default)]
    pub query_param: Option<String>,
    #[serde(default)]
    pub extra_headers_json: Option<String>,
    #[serde(default)]
    pub default_new_tools_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i32>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateMcpServerInput {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub credential_id: Option<u64>,
    #[serde(default)]
    pub header_name: Option<String>,
    #[serde(default)]
    pub scheme: Option<String>,
    #[serde(default)]
    pub query_param: Option<String>,
    #[serde(default)]
    pub extra_headers_json: Option<String>,
    #[serde(default)]
    pub is_enabled: Option<bool>,
    #[serde(default)]
    pub default_new_tools_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i32>,
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::created_at.desc())
        .order_by(McpServer::id.desc())
        .get()
        .await?;

    let tools = McpTool::query()
        .filter(McpTool::user_id.eq(user.id) & McpTool::is_removed_upstream.eq(false))
        .get()
        .await?;

    let mut total_by_server: HashMap<u64, usize> = HashMap::new();
    let mut enabled_by_server: HashMap<u64, usize> = HashMap::new();
    for tool in tools {
        *total_by_server.entry(tool.mcp_server_id).or_insert(0) += 1;
        if tool.is_enabled {
            *enabled_by_server.entry(tool.mcp_server_id).or_insert(0) += 1;
        }
    }

    let items: Vec<serde_json::Value> = servers
        .into_iter()
        .map(|server| {
            json!({
                "id": server.id,
                "name": server.name,
                "slug": server.slug,
                "endpoint_url": server.endpoint_url,
                "detected_protocol_version": server.detected_protocol_version,
                "auth_mode": server.auth_mode,
                "is_enabled": server.is_enabled,
                "sync_status": server.sync_status,
                "last_synced_at": server.last_synced_at,
                "last_sync_error": server.last_sync_error,
                "tool_count": total_by_server.get(&server.id).copied().unwrap_or(0),
                "enabled_tool_count": enabled_by_server.get(&server.id).copied().unwrap_or(0),
            })
        })
        .collect();

    Ok(inertia::render(
        "McpServers/Index",
        props! {
            "servers" => items,
        },
    ))
}

pub async fn create(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let credentials = load_static_credentials(user.id).await?;
    Ok(inertia::render(
        "McpServers/Create",
        props! {
            credentials,
        },
    ))
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreMcpServerInput>,
) -> laravel::Result<Redirect> {
    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    if let Err(err) = ssrf::validate_outbound_url(&input.endpoint_url, allow_private) {
        invalid!(endpoint_url => err.to_string());
    }

    if !is_valid_auth_mode(&input.auth_mode) {
        invalid!(auth_mode => "Invalid authentication mode.");
    }

    let new_tools_mode = input.default_new_tools_mode.as_deref().unwrap_or(NEW_TOOLS_ENABLE_ALL);
    if !is_valid_new_tools_mode(new_tools_mode) {
        invalid!(default_new_tools_mode => "Invalid default mode for newly discovered tools.");
    }

    let timeout_ms = input.timeout_ms.unwrap_or(30_000);
    if !(1_000..=60_000).contains(&timeout_ms) {
        invalid!(timeout_ms => "Timeout must be between 1,000 and 60,000 milliseconds.");
    }

    let slug_source = input
        .slug
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&input.name);
    let slug = match normalize_server_slug(slug_source) {
        Ok(s) => s,
        Err(msg) => invalid!(slug => msg),
    };

    let auth_injection = build_auth_injection_config(
        &input.auth_mode,
        input.header_name.as_deref(),
        input.scheme.as_deref(),
        input.query_param.as_deref(),
        input.extra_headers_json.as_deref(),
    )?;

    let validated_static_cred_id =
        validate_static_credential_if_needed(user.id, &input.auth_mode, input.credential_id).await?;

    let initial_sync_status = if input.auth_mode == AUTH_MODE_OAUTH2 {
        SYNC_STATUS_AUTH_REQUIRED
    } else {
        SYNC_STATUS_PENDING
    };

    let server = db::transaction(async |_tx| {
        let credential_id = if input.auth_mode == AUTH_MODE_OAUTH2 {
            let cred = create_dedicated_oauth_credential(user.id, &input.name, &slug).await?;
            Some(cred.id)
        } else {
            validated_static_cred_id
        };

        create!(McpServer {
            user_id: user.id,
            name: &input.name,
            slug: &slug,
            endpoint_url: input.endpoint_url.trim(),
            auth_mode: &input.auth_mode,
            credential_id: credential_id,
            auth_injection_config: auth_injection,
            default_new_tools_mode: new_tools_mode,
            sync_status: initial_sync_status,
            timeout_ms: timeout_ms,
        })
        .await
    })
    .await;

    let server = match server {
        Ok(s) => s,
        Err(err) if db::is_unique_violation(&err) => {
            invalid!(slug => "You already have an MCP server with that slug.");
        }
        Err(err) => return Err(err),
    };

    if server.auth_mode != AUTH_MODE_OAUTH2 {
        SyncMcpToolsJob {
            mcp_server_id: server.id,
        }
        .dispatch()
        .await?;
    }

    inertia::flash("toast", "MCP server added.")?;
    Ok(Redirect::to(format!("/mcp-servers/{}", server.id)))
}

pub async fn show(Authenticated(user): Authenticated<User>, mcp_server: McpServer) -> laravel::Result<Page> {
    user.authorize(McpServerPolicy::view, &mcp_server).await?;

    let tools = McpTool::query()
        .filter(McpTool::mcp_server_id.eq(mcp_server.id))
        .order_by(McpTool::is_removed_upstream.asc())
        .order_by(McpTool::upstream_name.asc())
        .get()
        .await?;

    let static_credentials = load_static_credentials(user.id).await?;
    let attached_credential = match mcp_server.credential_id {
        Some(cred_id) => Credential::first_where(Credential::id.eq(cred_id) & Credential::user_id.eq(user.id))
            .await?
            .map(|cred| {
                json!({
                    "id": cred.id,
                    "name": cred.name,
                    "kind": cred.kind,
                    "oauth_status": cred.oauth_status,
                    "oauth_expires_at": cred.oauth_expires_at,
                    "last_refreshed_at": cred.last_refreshed_at,
                })
            }),
        None => None,
    };

    let tool_rows: Vec<serde_json::Value> = tools
        .into_iter()
        .map(|tool| {
            let description = tool.description().map(ToOwned::to_owned);
            let input_schema = tool.input_schema();
            let read_only_hint = tool.read_only_hint();
            json!({
                "id": tool.id,
                "mcp_server_id": tool.mcp_server_id,
                "upstream_name": tool.upstream_name,
                "exposed_name": tool.exposed_name,
                "description": description,
                "input_schema": input_schema,
                "read_only_hint": read_only_hint,
                "is_enabled": tool.is_enabled,
                "is_removed_upstream": tool.is_removed_upstream,
                "last_seen_at": tool.last_seen_at,
            })
        })
        .collect();

    let app_has_public_https = ssrf::public_https_base_url(&laravel::config().app.url).is_some();

    Ok(inertia::render(
        "McpServers/Show",
        props! {
            "server" => mcp_server,
            "tools" => tool_rows,
            "credentials" => static_credentials,
            "attached_credential" => attached_credential,
            app_has_public_https,
        },
    ))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_server: McpServer,
    Valid(input): Valid<UpdateMcpServerInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;

    let name = input
        .name
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .unwrap_or(&mcp_server.name)
        .to_owned();

    let endpoint_url = if let Some(raw_url) = input.endpoint_url.as_deref().filter(|v| !v.trim().is_empty()) {
        if let Err(err) = ssrf::validate_outbound_url(raw_url, allow_private) {
            invalid!(endpoint_url => err.to_string());
        }
        raw_url.trim().to_owned()
    } else {
        mcp_server.endpoint_url.clone()
    };

    let auth_mode = input.auth_mode.as_deref().unwrap_or(&mcp_server.auth_mode).to_owned();
    if !is_valid_auth_mode(&auth_mode) {
        invalid!(auth_mode => "Invalid authentication mode.");
    }

    let is_enabled = input.is_enabled.unwrap_or(mcp_server.is_enabled);
    let default_new_tools_mode = input
        .default_new_tools_mode
        .as_deref()
        .unwrap_or(&mcp_server.default_new_tools_mode)
        .to_owned();
    if !is_valid_new_tools_mode(&default_new_tools_mode) {
        invalid!(default_new_tools_mode => "Invalid default mode for newly discovered tools.");
    }

    let timeout_ms = input.timeout_ms.unwrap_or(mcp_server.timeout_ms);
    if !(1_000..=60_000).contains(&timeout_ms) {
        invalid!(timeout_ms => "Timeout must be between 1,000 and 60,000 milliseconds.");
    }

    // Only rebuild auth_injection_config when auth/config fields are submitted (not on quick enable toggle).
    let auth_fields_submitted = input.auth_mode.is_some()
        || input.header_name.is_some()
        || input.scheme.is_some()
        || input.query_param.is_some()
        || input.extra_headers_json.is_some();

    let auth_injection = if auth_fields_submitted {
        build_auth_injection_config(
            &auth_mode,
            input
                .header_name
                .as_deref()
                .or(mcp_server.auth_injection_config.header_name.as_deref()),
            input
                .scheme
                .as_deref()
                .or(mcp_server.auth_injection_config.scheme.as_deref()),
            input
                .query_param
                .as_deref()
                .or(mcp_server.auth_injection_config.query_param.as_deref()),
            input.extra_headers_json.as_deref(),
        )?
    } else {
        mcp_server.auth_injection_config.clone()
    };

    let previous_oauth_cred_to_delete: Option<u64> =
        if mcp_server.auth_mode == AUTH_MODE_OAUTH2 && auth_mode != AUTH_MODE_OAUTH2 {
            mcp_server.credential_id
        } else {
            None
        };

    let new_credential_id = if auth_mode == AUTH_MODE_OAUTH2 {
        if mcp_server.auth_mode == AUTH_MODE_OAUTH2 && mcp_server.credential_id.is_some() {
            mcp_server.credential_id
        } else {
            let cred = create_dedicated_oauth_credential(user.id, &name, &mcp_server.slug).await?;
            Some(cred.id)
        }
    } else if auth_fields_submitted || input.credential_id.is_some() {
        let candidate = input.credential_id.or(mcp_server.credential_id);
        validate_static_credential_if_needed(user.id, &auth_mode, candidate).await?
    } else {
        mcp_server.credential_id
    };

    let server_id = mcp_server.id;
    db::transaction(async |_tx| {
        update!(mcp_server {
            name: &name,
            endpoint_url: &endpoint_url,
            auth_mode: &auth_mode,
            credential_id: new_credential_id,
            auth_injection_config: auth_injection,
            is_enabled: is_enabled,
            default_new_tools_mode: &default_new_tools_mode,
            timeout_ms: timeout_ms,
        })
        .await?;

        if let Some(old_oauth_id) = previous_oauth_cred_to_delete {
            Credential::query()
                .filter(
                    Credential::id.eq(old_oauth_id)
                        & Credential::user_id.eq(user.id)
                        & Credential::kind.eq(CREDENTIAL_KIND_OAUTH2),
                )
                .delete()
                .await?;
        }

        Ok(())
    })
    .await?;

    upstream_mcp::session_pool().evict_server(server_id).await;
    inertia::flash("toast", "MCP server updated.")?;
    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, mcp_server: McpServer) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::delete, &mcp_server).await?;

    let server_id = mcp_server.id;
    let oauth_cred_id = if mcp_server.auth_mode == AUTH_MODE_OAUTH2 {
        mcp_server.credential_id
    } else {
        None
    };

    db::transaction(async |_tx| {
        mcp_server.delete().await?;

        if let Some(cred_id) = oauth_cred_id {
            Credential::query()
                .filter(
                    Credential::id.eq(cred_id)
                        & Credential::user_id.eq(user.id)
                        & Credential::kind.eq(CREDENTIAL_KIND_OAUTH2),
                )
                .delete()
                .await?;
        }

        Ok(())
    })
    .await?;

    upstream_mcp::session_pool().evict_server(server_id).await;
    inertia::flash("toast", "MCP server deleted.")?;
    Ok(Redirect::to("/mcp-servers"))
}

async fn load_static_credentials(user_id: u64) -> laravel::Result<Vec<serde_json::Value>> {
    let creds = Credential::query()
        .filter(Credential::user_id.eq(user_id) & Credential::kind.eq(CREDENTIAL_KIND_STATIC_SECRET))
        .order_by(Credential::name.asc())
        .get()
        .await?;

    Ok(creds
        .into_iter()
        .map(|cred| {
            json!({
                "id": cred.id,
                "name": cred.name,
                "slug": cred.slug,
                "allowed_hosts": cred.allowed_hosts,
            })
        })
        .collect())
}

async fn validate_static_credential_if_needed(
    user_id: u64,
    auth_mode: &str,
    credential_id: Option<u64>,
) -> laravel::Result<Option<u64>> {
    match auth_mode {
        AUTH_MODE_NONE | AUTH_MODE_OAUTH2 => Ok(None),
        AUTH_MODE_BEARER_TOKEN | AUTH_MODE_CUSTOM_HEADER | AUTH_MODE_QUERY_PARAM => {
            let Some(cred_id) = credential_id else {
                invalid!(credential_id => "Select a static secret credential for this authentication mode.");
            };
            let Some(cred) = Credential::first_where(
                Credential::id.eq(cred_id)
                    & Credential::user_id.eq(user_id)
                    & Credential::kind.eq(CREDENTIAL_KIND_STATIC_SECRET),
            )
            .await?
            else {
                invalid!(credential_id => "Selected credential was not found or is not a static secret.");
            };
            Ok(Some(cred.id))
        }
        _ => invalid!(auth_mode => "Invalid authentication mode."),
    }
}

fn build_auth_injection_config(
    auth_mode: &str,
    header_name: Option<&str>,
    scheme: Option<&str>,
    query_param: Option<&str>,
    extra_headers_json: Option<&str>,
) -> laravel::Result<AuthInjectionConfig> {
    let header_name = header_name
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);
    let scheme = scheme.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
    let query_param = query_param
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned);

    if auth_mode == AUTH_MODE_CUSTOM_HEADER && header_name.is_none() {
        invalid!(header_name => "Header name is required for custom header authentication.");
    }
    if auth_mode == AUTH_MODE_QUERY_PARAM && query_param.is_none() {
        invalid!(query_param => "Query parameter name is required for query parameter authentication.");
    }

    let extra_headers: BTreeMap<String, String> = match extra_headers_json.map(str::trim).filter(|s| !s.is_empty()) {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|_| ())
            .unwrap_or_else(|_| BTreeMap::new()),
        None => BTreeMap::new(),
    };

    if let Some(raw) = extra_headers_json.map(str::trim).filter(|s| !s.is_empty())
        && serde_json::from_str::<BTreeMap<String, String>>(raw).is_err()
    {
        invalid!(extra_headers_json => "Extra headers must be a JSON object mapping header names to strings.");
    }

    Ok(AuthInjectionConfig {
        header_name,
        scheme,
        query_param,
        extra_headers,
    })
}

async fn create_dedicated_oauth_credential(
    user_id: u64,
    server_name: &str,
    server_slug: &str,
) -> laravel::Result<Credential> {
    let base_slug = slugify_credential(&format!("{server_slug}-oauth"));
    let mut slug = base_slug.clone();
    let mut suffix = 2u32;

    loop {
        let created = create!(Credential {
            user_id,
            name: format!("{server_name} OAuth"),
            slug: &slug,
            kind: CREDENTIAL_KIND_OAUTH2,
            allowed_hosts: HostAllowlist::default(),
            secret_payload: CredentialPayload::oauth2_empty(),
            oauth_status: Some(OAUTH_STATUS_DISCONNECTED),
        })
        .await;

        match created {
            Ok(cred) => return Ok(cred),
            Err(err) if db::is_unique_violation(&err) && suffix <= 50 => {
                slug = format!("{base_slug}-{suffix}");
                suffix += 1;
            }
            Err(err) => return Err(err),
        }
    }
}
