use std::collections::{BTreeMap, HashMap, HashSet};

use http::{HeaderName, HeaderValue};
use laravel::crypt::Encrypted;
use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};
use serde_json::json;

use crate::actions::mcp_servers::refresh_tool_names;
use crate::config::services::PlatformConfig;
use crate::http::handlers::mcp_server_tool_prefixes::validated_tool_prefix;
use crate::jobs::SyncMcpToolsJob;
use crate::models::{
    AUTH_MODE_BEARER_TOKEN, AUTH_MODE_CUSTOM_HEADER, AUTH_MODE_NONE, AUTH_MODE_OAUTH2, AUTH_MODE_QUERY_PARAM,
    AuthInjectionConfig, CREDENTIAL_KIND_OAUTH2, CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload,
    HostAllowlist, McpServer, McpServerPolicy, McpTool, NEW_TOOLS_ENABLE_ALL, OAUTH_STATUS_DISCONNECTED,
    OAuthServerConfig, SYNC_STATUS_AUTH_REQUIRED, SYNC_STATUS_PENDING, User, is_valid_auth_mode,
    is_valid_new_tools_mode, normalize_server_slug, slugify_credential,
};
use crate::services::upstream_mcp::FORBIDDEN_CUSTOM_HEADERS;
use crate::services::{ssrf, upstream_mcp};

#[laravel::input]
#[validate(authenticated)]
pub struct StoreMcpServerInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[serde(default)]
    #[validate(max_length(64))]
    pub slug: Option<String>,
    #[serde(default)]
    #[validate(max_length(64))]
    pub tool_prefix: Option<String>,
    #[validate(required, max_length(1024))]
    pub endpoint_url: String,
    #[validate(required)]
    pub auth_mode: String,
    #[serde(default)]
    pub credential_id: Option<u64>,
    #[serde(default)]
    #[validate(max_length(128))]
    pub header_name: Option<String>,
    #[serde(default)]
    #[validate(max_length(64))]
    pub scheme: Option<String>,
    #[serde(default)]
    #[validate(max_length(128))]
    pub query_param: Option<String>,
    #[serde(default)]
    #[validate(max_length(8192))]
    pub extra_headers_json: Option<String>,
    #[serde(default)]
    #[validate(max_length(256))]
    pub oauth_client_id: Option<String>,
    #[serde(default)]
    #[validate(max_length(1024))]
    pub oauth_client_secret: Option<String>,
    #[serde(default)]
    pub default_new_tools_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i32>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateMcpServerInput {
    #[serde(default)]
    #[validate(max_length(120))]
    pub name: Option<String>,
    #[serde(default)]
    #[validate(max_length(1024))]
    pub endpoint_url: Option<String>,
    #[serde(default)]
    pub auth_mode: Option<String>,
    #[serde(default)]
    pub credential_id: Option<u64>,
    #[validate(max_length(128))]
    pub header_name: Sometimes<Option<String>>,
    #[validate(max_length(64))]
    pub scheme: Sometimes<Option<String>>,
    #[validate(max_length(128))]
    pub query_param: Sometimes<Option<String>>,
    #[validate(max_length(8192))]
    pub extra_headers_json: Sometimes<Option<String>>,
    #[validate(max_length(256))]
    pub oauth_client_id: Sometimes<Option<String>>,
    #[validate(max_length(1024))]
    pub oauth_client_secret: Sometimes<Option<String>>,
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

    let shared_sources = shared_sources_of(&servers).await?;
    let linked_source_ids: HashSet<u64> = servers.iter().filter_map(|server| server.linked_server_id).collect();
    let shared_servers = servers_shared_by_others(user.id, &linked_source_ids).await?;

    let items: Vec<serde_json::Value> = servers
        .into_iter()
        .map(|server| {
            let shared_from = server
                .linked_server_id
                .map(|source_id| shared_sources.get(&source_id).cloned().unwrap_or_default());
            json!({
                "id": server.id,
                "name": server.name,
                "slug": server.slug,
                "tool_prefix": server.tool_prefix,
                "endpoint_url": server.endpoint_url,
                "transport_mode": server.transport_mode,
                "local_config": server.local_config,
                "is_shared": server.is_shared,
                "shared_from": shared_from,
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
            shared_servers,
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

    let tool_prefix = validated_tool_prefix(user.id, input.tool_prefix.as_deref(), None).await?;

    let extra_headers = parse_and_validate_extra_headers(input.extra_headers_json.as_deref(), &input.auth_mode)?;
    let auth_injection = build_and_validate_auth_injection_config(
        &input.auth_mode,
        input.header_name.as_deref(),
        input.scheme.as_deref(),
        input.query_param.as_deref(),
        extra_headers,
    )?;

    let validated_static_cred_id =
        validate_static_credential_if_needed(user.id, &input.auth_mode, input.credential_id).await?;

    let initial_oauth_config = if input.auth_mode == AUTH_MODE_OAUTH2 {
        input
            .oauth_client_id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|cid| OAuthServerConfig {
                client_id: Some(cid.to_owned()),
                ..Default::default()
            })
    } else {
        None
    };

    let initial_oauth_secret = if input.auth_mode == AUTH_MODE_OAUTH2 {
        input
            .oauth_client_secret
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
    } else {
        None
    };

    if initial_oauth_secret.is_some() && initial_oauth_config.is_none() {
        invalid!(oauth_client_id => "Provide a pre-registered OAuth client ID when setting a client secret.");
    }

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
            tool_prefix: &tool_prefix,
            endpoint_url: input.endpoint_url.trim(),
            auth_mode: &input.auth_mode,
            credential_id: credential_id,
            auth_injection_config: auth_injection,
            oauth_config: initial_oauth_config,
            oauth_client_secret: initial_oauth_secret,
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
    let has_oauth_client_secret = mcp_server.oauth_client_secret.is_some();

    let shared_from = match mcp_server.linked_server_id {
        Some(source_id) => Some(
            shared_sources_of(std::slice::from_ref(&mcp_server))
                .await?
                .remove(&source_id)
                .unwrap_or_default(),
        ),
        None => None,
    };
    let linked_user_count = McpServer::query()
        .filter(McpServer::linked_server_id.eq(mcp_server.id))
        .count()
        .await?;

    Ok(inertia::render(
        "McpServers/Show",
        props! {
            "server" => mcp_server,
            "tools" => tool_rows,
            "credentials" => static_credentials,
            "attached_credential" => attached_credential,
            app_has_public_https,
            has_oauth_client_secret,
            shared_from,
            linked_user_count,
        },
    ))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_server: McpServer,
    Valid(input): Valid<UpdateMcpServerInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    if mcp_server.is_local() || mcp_server.is_linked() {
        return update_enabled_only(mcp_server, input.is_enabled).await;
    }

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

    let endpoint_changed = endpoint_url != mcp_server.endpoint_url;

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

    // Resolve optional clearable fields with Sometimes so omitted fields preserve existing values
    // while explicitly submitted empty fields clear them (M1 & M2).
    let resolved_header_name = match &input.header_name {
        Sometimes::Present(val) => val.as_deref(),
        Sometimes::Missing => mcp_server.auth_injection_config.header_name.as_deref(),
    };
    let resolved_scheme = match &input.scheme {
        Sometimes::Present(val) => val.as_deref(),
        Sometimes::Missing => mcp_server.auth_injection_config.scheme.as_deref(),
    };
    let resolved_query_param = match &input.query_param {
        Sometimes::Present(val) => val.as_deref(),
        Sometimes::Missing => mcp_server.auth_injection_config.query_param.as_deref(),
    };
    let resolved_extra_headers = match &input.extra_headers_json {
        Sometimes::Present(val) => parse_and_validate_extra_headers(val.as_deref(), &auth_mode)?,
        Sometimes::Missing => {
            validate_extra_headers_map(&mcp_server.auth_injection_config.extra_headers, &auth_mode)?;
            mcp_server.auth_injection_config.extra_headers.clone()
        }
    };

    let auth_fields_submitted = input.auth_mode.is_some()
        || matches!(input.header_name, Sometimes::Present(_))
        || matches!(input.scheme, Sometimes::Present(_))
        || matches!(input.query_param, Sometimes::Present(_))
        || matches!(input.extra_headers_json, Sometimes::Present(_));

    let auth_injection = if auth_fields_submitted {
        build_and_validate_auth_injection_config(
            &auth_mode,
            resolved_header_name,
            resolved_scheme,
            resolved_query_param,
            resolved_extra_headers,
        )?
    } else {
        mcp_server.auth_injection_config.clone()
    };

    let leaving_oauth = mcp_server.auth_mode == AUTH_MODE_OAUTH2 && auth_mode != AUTH_MODE_OAUTH2;
    let reset_oauth_state = leaving_oauth || (auth_mode == AUTH_MODE_OAUTH2 && endpoint_changed);

    let previous_oauth_cred_to_delete: Option<u64> = if leaving_oauth { mcp_server.credential_id } else { None };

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

    // Determine updated OAuth config & client secret (M3 & M5).
    let mut new_oauth_config = if reset_oauth_state {
        None
    } else {
        mcp_server.oauth_config.clone()
    };
    let mut new_oauth_client_secret: Option<Option<String>> = if reset_oauth_state { Some(None) } else { None };

    if auth_mode == AUTH_MODE_OAUTH2 {
        if let Sometimes::Present(cid_opt) = &input.oauth_client_id {
            let trimmed = cid_opt.as_deref().map(str::trim).filter(|s| !s.is_empty());
            match trimmed {
                Some(cid) => {
                    let mut cfg = new_oauth_config.unwrap_or_default();
                    cfg.client_id = Some(cid.to_owned());
                    new_oauth_config = Some(cfg);
                }
                None => {
                    if let Some(cfg) = &mut new_oauth_config {
                        cfg.client_id = None;
                    }
                }
            }
        }
        if let Sometimes::Present(Some(secret)) = &input.oauth_client_secret {
            let trimmed = secret.trim();
            if !trimmed.is_empty() {
                new_oauth_client_secret = Some(Some(trimmed.to_owned()));
            }
        }
    }

    let next_sync_status = if reset_oauth_state && auth_mode == AUTH_MODE_OAUTH2 {
        SYNC_STATUS_AUTH_REQUIRED.to_owned()
    } else {
        mcp_server.sync_status.clone()
    };

    let server_id = mcp_server.id;
    db::transaction(async |_tx| {
        update!(mcp_server {
            name: &name,
            endpoint_url: &endpoint_url,
            auth_mode: &auth_mode,
            credential_id: new_credential_id,
            auth_injection_config: auth_injection,
            oauth_config: new_oauth_config,
            is_enabled: is_enabled,
            default_new_tools_mode: &default_new_tools_mode,
            sync_status: &next_sync_status,
            timeout_ms: timeout_ms,
        })
        .await?;

        if let Some(secret_change) = new_oauth_client_secret {
            match secret_change {
                Some(secret) => {
                    update!(mcp_server {
                        oauth_client_secret: secret,
                    })
                    .await?;
                }
                None => {
                    update!(mcp_server {
                        oauth_client_secret: None::<Encrypted<String>>,
                    })
                    .await?;
                }
            }
        }

        if let Some(old_oauth_id) = previous_oauth_cred_to_delete {
            Credential::query()
                .filter(
                    Credential::id.eq(old_oauth_id)
                        & Credential::user_id.eq(user.id)
                        & Credential::kind.eq(CREDENTIAL_KIND_OAUTH2),
                )
                .delete()
                .await?;
        } else if reset_oauth_state
            && let Some(cred_id) = new_credential_id
            && let Some(mut cred) = Credential::first_where(
                Credential::id.eq(cred_id)
                    & Credential::user_id.eq(user.id)
                    & Credential::kind.eq(CREDENTIAL_KIND_OAUTH2),
            )
            .await?
        {
            update!(cred {
                secret_payload: CredentialPayload::oauth2_empty(),
                oauth_status: Some(OAUTH_STATUS_DISCONNECTED),
                oauth_expires_at: None::<laravel::time::Timestamp>,
            })
            .await?;
        }

        Ok(())
    })
    .await?;

    upstream_mcp::session_pool().evict_server(server_id).await;
    inertia::flash("toast", "MCP server updated.")?;
    Ok(Redirect::back())
}

/// Local and linked servers use this route only as a kill switch: local launch settings have their own
/// handler, and a linked server's connection belongs to the user who shares it.
async fn update_enabled_only(mut mcp_server: McpServer, is_enabled: Option<bool>) -> laravel::Result<Redirect> {
    if let Some(is_enabled) = is_enabled {
        update!(mcp_server { is_enabled: is_enabled }).await?;
        inertia::flash("toast", "MCP server updated.")?;
    }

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
    // A tool that shared its name with one of the deleted server's tools is unique again...
    refresh_tool_names(user.id).await?;
    inertia::flash("toast", "MCP server deleted.")?;
    Ok(Redirect::to("/mcp-servers"))
}

/// What a user may know about the shared server behind one of their linked servers.
#[derive(Clone, Default, serde::Serialize)]
struct SharedSource {
    owner_name: Option<String>,
    endpoint_host: Option<String>,
    is_available: bool,
}

/// Describes the shared servers that `servers` link to, keyed by the shared server's id.
async fn shared_sources_of(servers: &[McpServer]) -> laravel::Result<HashMap<u64, SharedSource>> {
    let source_ids: Vec<u64> = servers.iter().filter_map(|server| server.linked_server_id).collect();
    if source_ids.is_empty() {
        return Ok(HashMap::new());
    }

    let sources = McpServer::query().filter(McpServer::id.is_in(source_ids)).get().await?;
    let owner_names = user_names(sources.iter().map(|source| source.user_id).collect()).await?;

    Ok(sources
        .into_iter()
        .map(|source| {
            let description = SharedSource {
                owner_name: owner_names.get(&source.user_id).cloned(),
                endpoint_host: endpoint_host(&source.endpoint_url),
                is_available: source.is_offered_to_others(),
            };
            (source.id, description)
        })
        .collect())
}

/// Servers other users offer that this user has not added yet.
async fn servers_shared_by_others(
    user_id: u64,
    already_linked: &HashSet<u64>,
) -> laravel::Result<Vec<serde_json::Value>> {
    let offered: Vec<McpServer> = McpServer::query()
        .filter(McpServer::is_shared.eq(true) & McpServer::is_enabled.eq(true) & McpServer::user_id.ne(user_id))
        .order_by(McpServer::name.asc())
        .order_by(McpServer::id.asc())
        .get()
        .await?
        .into_iter()
        .filter(|server| server.is_offered_to_others() && !already_linked.contains(&server.id))
        .collect();
    if offered.is_empty() {
        return Ok(Vec::new());
    }

    let owner_names = user_names(offered.iter().map(|server| server.user_id).collect()).await?;
    let offered_ids: Vec<u64> = offered.iter().map(|server| server.id).collect();
    let mut tool_counts: HashMap<u64, usize> = HashMap::new();
    let offered_tools = McpTool::query()
        .filter(
            McpTool::mcp_server_id.is_in(offered_ids)
                & McpTool::is_enabled.eq(true)
                & McpTool::is_removed_upstream.eq(false),
        )
        .get()
        .await?;
    for tool in offered_tools {
        *tool_counts.entry(tool.mcp_server_id).or_insert(0) += 1;
    }

    Ok(offered
        .into_iter()
        .map(|server| {
            json!({
                "id": server.id,
                "name": server.name,
                "owner_name": owner_names.get(&server.user_id),
                "endpoint_host": endpoint_host(&server.endpoint_url),
                "tool_count": tool_counts.get(&server.id).copied().unwrap_or(0),
            })
        })
        .collect())
}

async fn user_names(user_ids: Vec<u64>) -> laravel::Result<HashMap<u64, String>> {
    let users = User::query().filter(User::id.is_in(user_ids)).get().await?;
    Ok(users.into_iter().map(|user| (user.id, user.name)).collect())
}

/// Only the host is shown to other users, because a URL's path or query may carry the owner's secrets.
fn endpoint_host(endpoint_url: &str) -> Option<String> {
    url::Url::parse(endpoint_url)
        .ok()
        .and_then(|url| url.host_str().map(ToOwned::to_owned))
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

fn parse_and_validate_extra_headers(
    extra_headers_json: Option<&str>,
    auth_mode: &str,
) -> laravel::Result<BTreeMap<String, String>> {
    let Some(raw) = extra_headers_json.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(BTreeMap::new());
    };

    let map: BTreeMap<String, String> = match serde_json::from_str(raw) {
        Ok(m) => m,
        Err(_) => {
            invalid!(extra_headers_json => "Extra headers must be a JSON object mapping header names to strings.");
        }
    };

    validate_extra_headers_map(&map, auth_mode)?;
    Ok(map)
}

fn validate_extra_headers_map(map: &BTreeMap<String, String>, auth_mode: &str) -> laravel::Result<()> {
    for (raw_name, raw_val) in map {
        let lower = raw_name.trim().to_ascii_lowercase();
        if FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str())
            || (lower == "authorization" && matches!(auth_mode, AUTH_MODE_BEARER_TOKEN | AUTH_MODE_OAUTH2))
        {
            invalid!(extra_headers_json => format!("Header `{raw_name}` is reserved and cannot be set in extra headers."));
        }
        if HeaderName::from_bytes(lower.as_bytes()).is_err() {
            invalid!(extra_headers_json => format!("Invalid HTTP header name `{raw_name}`."));
        }
        if HeaderValue::from_str(raw_val).is_err() {
            invalid!(extra_headers_json => format!("Invalid HTTP header value for `{raw_name}`."));
        }
    }
    Ok(())
}

fn build_and_validate_auth_injection_config(
    auth_mode: &str,
    header_name: Option<&str>,
    scheme: Option<&str>,
    query_param: Option<&str>,
    extra_headers: BTreeMap<String, String>,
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

    if auth_mode == AUTH_MODE_CUSTOM_HEADER {
        let Some(ref h) = header_name else {
            invalid!(header_name => "Header name is required for custom header authentication.");
        };
        let lower = h.to_ascii_lowercase();
        if FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str()) {
            invalid!(header_name => format!("Header `{h}` is reserved and cannot be used."));
        }
        if HeaderName::from_bytes(lower.as_bytes()).is_err() {
            invalid!(header_name => format!("Invalid HTTP header name `{h}`."));
        }
        if let Some(ref s) = scheme
            && HeaderValue::from_str(s).is_err()
        {
            invalid!(scheme => "Scheme contains invalid HTTP header characters.");
        }
    }

    if auth_mode == AUTH_MODE_QUERY_PARAM && query_param.is_none() {
        invalid!(query_param => "Query parameter name is required for query parameter authentication.");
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
