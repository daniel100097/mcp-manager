use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Body as AxumBody;
use http::header::{AUTHORIZATION, RETRY_AFTER, USER_AGENT, WWW_AUTHENTICATE};
use laravel::context::Context as LaravelContext;
use laravel::db;
use laravel::http::StatusCode;
use laravel::model::update;
use laravel::prelude::*;
use serde_json::json;

use crate::config::services::PlatformConfig;
use crate::models::{Machine, MachineToken, Project, User, hash_token, normalize_agent_slug, normalize_project_key};
use crate::services::audit;
use crate::services::gateway::{self, BRIDGE_HEADER, GatewayContext};

const MAX_AUTO_DISCOVERED_PROJECTS_PER_USER: u64 = 500;
const MCP_GATEWAY_RATE_LIMIT_PER_MIN: usize = 120;
const AUTO_DISCOVER_LIMIT_PER_HOUR: usize = 30;
const REQUIRED_2026_PROTOCOL_VERSION: &str = "2026-07-28";

/// Lightweight in-memory sliding-window rate limiter so `/mcp` never burns SQLite writes on throttle checks.
#[derive(Default)]
struct MemoryRateLimiter {
    windows: Mutex<HashMap<String, Vec<Instant>>>,
}

impl MemoryRateLimiter {
    fn check(&self, key: &str, max_hits: usize, window: Duration) -> Result<(), u64> {
        let now = Instant::now();
        let mut map = self.windows.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 10_000 {
            map.retain(|_, hits| hits.last().is_some_and(|t| now.duration_since(*t) < window));
        }
        let hits = map.entry(key.to_owned()).or_default();
        hits.retain(|t| now.duration_since(*t) < window);
        if hits.len() >= max_hits {
            let oldest = hits[0];
            let retry_after = window.saturating_sub(now.duration_since(oldest)).as_secs().max(1);
            return Err(retry_after);
        }
        hits.push(now);
        Ok(())
    }
}

static GATEWAY_LIMITER: OnceLock<MemoryRateLimiter> = OnceLock::new();

fn gateway_limiter() -> &'static MemoryRateLimiter {
    GATEWAY_LIMITER.get_or_init(MemoryRateLimiter::default)
}

pub async fn method_not_allowed() -> Response {
    Response::new((
        StatusCode::METHOD_NOT_ALLOWED,
        [(http::header::ALLOW, "POST")],
        Json(json!({
            "error": "This unified MCP gateway runs in stateless Streamable HTTP mode. Send JSON-RPC requests via POST /mcp.",
        })),
    ))
}

pub async fn handle(request: Request) -> laravel::Result<Response> {
    let (token, user, machine) = match authenticate_machine_token(&request).await? {
        Ok(authenticated) => authenticated,
        Err(response) => return Ok(response),
    };
    if let Err(response) = check_token_rate_limit(&token) {
        return Ok(response);
    }

    // M1: Strictly enforce MCP_REQUIRE_2026 (including rejecting missing headers!).
    if laravel::config().section::<PlatformConfig>().mcp_require_2026 {
        let header_ver = request.header("mcp-protocol-version");
        if header_ver != Some(REQUIRED_2026_PROTOCOL_VERSION) {
            return Ok(Response::new((
                StatusCode::BAD_REQUEST,
                Json(json!({
                    "error": format!("This gateway requires MCP-Protocol-Version: {REQUIRED_2026_PROTOCOL_VERSION}.")
                })),
            )));
        }
    }

    let gw_ctx = match build_gateway_context(&request, token, user, machine).await? {
        Ok(gw_ctx) => gw_ctx,
        Err(response) => return Ok(response),
    };

    let mut http_req = request.into_http();
    http_req.extensions_mut().insert(gw_ctx);

    let laravel_ctx = LaravelContext::current().expect("Laravel context must be active");
    let service = gateway::build_request_gateway_service(laravel_ctx);
    let http_resp = service.handle(http_req).await;

    let converted = http_resp.map(AxumBody::new);
    Ok(Response::from_http(converted))
}

/// Resolves the machine, project and agent that a machine-token request acts as.
pub async fn resolve_gateway_context(request: &Request) -> laravel::Result<Result<GatewayContext, Response>> {
    let (token, user, machine) = match authenticate_machine_token(request).await? {
        Ok(authenticated) => authenticated,
        Err(response) => return Ok(Err(response)),
    };
    if let Err(response) = check_token_rate_limit(&token) {
        return Ok(Err(response));
    }

    build_gateway_context(request, token, user, machine).await
}

pub async fn authenticate_machine_token(
    request: &Request,
) -> laravel::Result<Result<(MachineToken, User, Machine), Response>> {
    let Some(token_plaintext) = extract_bearer_token(request) else {
        return Ok(Err(unauthorized_response("Missing or malformed Bearer machine token.")));
    };

    if !token_plaintext.starts_with("mcpm_mt_") {
        return Ok(Err(unauthorized_response("Invalid machine token format.")));
    }

    let token_hash = hash_token(token_plaintext);
    let Some(token) = MachineToken::first_where(MachineToken::token_hash.eq(&token_hash)).await? else {
        return Ok(Err(unauthorized_response("Invalid machine token.")));
    };

    let now: laravel::time::Timestamp = laravel::now().into();
    if token.revoked_at.is_some() {
        return Ok(Err(unauthorized_response("This machine token has been revoked.")));
    }
    if let Some(expires_at) = &token.expires_at
        && expires_at <= &now
    {
        return Ok(Err(unauthorized_response("This machine token has expired.")));
    }

    // Uncached per-request lookup of User (gateway_paused) & Machine (is_enabled) per SPEC §7.1.
    let Some(user) = User::find(token.user_id).await? else {
        return Ok(Err(unauthorized_response("Token owner no longer exists.")));
    };
    let Some(machine) = Machine::first_where(Machine::id.eq(token.machine_id) & Machine::user_id.eq(user.id)).await?
    else {
        return Ok(Err(unauthorized_response("Token machine no longer exists.")));
    };

    Ok(Ok((token, user, machine)))
}

/// Per-token in-memory rate limit (120 req/min) with Retry-After header.
fn check_token_rate_limit(token: &MachineToken) -> Result<(), Response> {
    let rate_key = format!("token:{}", token.id);
    gateway_limiter()
        .check(&rate_key, MCP_GATEWAY_RATE_LIMIT_PER_MIN, Duration::from_secs(60))
        .map_err(|retry_after| {
            Response::new((
                StatusCode::TOO_MANY_REQUESTS,
                [(RETRY_AFTER, retry_after.to_string())],
                Json(json!({ "error": "Rate limit exceeded for this machine token." })),
            ))
        })
}

async fn build_gateway_context(
    request: &Request,
    token: MachineToken,
    user: User,
    machine: Machine,
) -> laravel::Result<Result<GatewayContext, Response>> {
    let client_ip = Some(request.ip().to_string());

    // Resolve agent identity without consuming body (SPEC §5.2).
    let raw_query = request.uri().query().unwrap_or("");
    let query_agent = find_query_param(raw_query, "agent");
    let query_project = find_query_param(raw_query, "project");
    let header_agent = request.header("x-mcp-agent").map(ToOwned::to_owned);
    let header_project = request.header("x-mcp-project").map(ToOwned::to_owned);
    let header_project_path = request
        .header("x-mcp-project-path")
        .map(|s| s.trim().chars().take(512).collect::<String>())
        .filter(|s| !s.is_empty());
    let user_agent = request.header(USER_AGENT).map(ToOwned::to_owned);

    let agent_raw = header_agent.clone().or(query_agent.clone()).or(user_agent.clone());
    let named_agent = token
        .bound_agent_slug
        .clone()
        .or_else(|| header_agent.as_deref().and_then(normalize_agent_slug))
        .or_else(|| query_agent.as_deref().and_then(normalize_agent_slug))
        .or_else(|| infer_agent_from_user_agent(user_agent.as_deref()));
    // Every call is attributed to an agent, so a client that cannot be named is turned away before it acts...
    let Some(agent_slug) = named_agent else {
        return Ok(Err(Response::new((
            StatusCode::BAD_REQUEST,
            Json(json!({
                "error": "Name the connecting agent: add `?agent=<name>` to the MCP URL, send an `X-MCP-Agent` header, pass `--agent` to `mcp-manager bridge`, or use a machine token locked to an agent.",
            })),
        ))));
    };

    // Resolve project context (SPEC §5.2 & M3).
    let caller_project_key = header_project
        .as_deref()
        .or(query_project.as_deref())
        .and_then(normalize_project_key);

    let mut project_id: Option<u64> = None;
    let mut project_key: Option<String> = None;
    let mut project_conflict = false;
    let mut project_key_ignored = false;

    if let Some(bound_pid) = token.bound_project_id {
        if let Some(bound_project) =
            Project::first_where(Project::id.eq(bound_pid) & Project::user_id.eq(user.id)).await?
        {
            if let Some(ref requested_key) = caller_project_key
                && requested_key != &bound_project.project_key
            {
                project_conflict = true;
            }
            project_id = Some(bound_project.id);
            project_key = Some(bound_project.project_key);
        } else {
            project_conflict = true;
        }
    } else if let Some(ref key) = caller_project_key {
        let allow_writes = !user.gateway_paused && machine.is_enabled && request.header("origin").is_none();
        match resolve_or_auto_discover_project(user.id, &machine, key, header_project_path.as_deref(), allow_writes)
            .await?
        {
            Some(project) => {
                project_id = Some(project.id);
                project_key = Some(project.project_key);
            }
            None => {
                project_key_ignored = true;
            }
        }
    }

    audit::last_seen_buffer().record(token.id, machine.id, project_id, client_ip.clone());

    Ok(Ok(GatewayContext {
        user_id: user.id,
        machine_id: machine.id,
        machine_name: machine.name,
        machine_token_id: token.id,
        project_id,
        project_key,
        project_conflict,
        requested_project_key: caller_project_key,
        project_key_ignored,
        agent_slug,
        agent_raw,
        client_ip,
        gateway_paused: user.gateway_paused,
        management_enabled: user.agent_management_enabled,
        machine_is_enabled: machine.is_enabled,
        via_bridge: request.header(BRIDGE_HEADER).is_some(),
    }))
}

async fn resolve_or_auto_discover_project(
    user_id: u64,
    machine: &Machine,
    project_key: &str,
    path_hint: Option<&str>,
    allow_writes: bool,
) -> laravel::Result<Option<Project>> {
    if let Some(mut existing) =
        Project::first_where(Project::user_id.eq(user_id) & Project::project_key.eq(project_key)).await?
    {
        // Only update path_hint for auto-discovered projects when the gateway & machine are active (M3).
        if allow_writes
            && existing.auto_discovered
            && let Some(hint) = path_hint
            && existing.path_hint.as_deref() != Some(hint)
        {
            let _ = update!(existing { path_hint: Some(hint) }).await;
        }
        return Ok(Some(existing));
    }

    if !allow_writes || !machine.allow_project_auto_discovery {
        return Ok(None);
    }

    let auto_count = Project::query()
        .filter(Project::user_id.eq(user_id) & Project::auto_discovered.eq(true))
        .count()
        .await?;
    if auto_count >= MAX_AUTO_DISCOVERED_PROJECTS_PER_USER {
        return Ok(None);
    }

    // Per-machine auto-discovery rate limit (SPEC §4.2 & M3).
    let discover_key = format!("autodiscover:{}", machine.id);
    if gateway_limiter()
        .check(&discover_key, AUTO_DISCOVER_LIMIT_PER_HOUR, Duration::from_secs(3600))
        .is_err()
    {
        return Ok(None);
    }

    let now: laravel::time::Timestamp = laravel::now().into();
    let uid = user_id as i64;
    let hint_val = path_hint.map(ToOwned::to_owned);
    db::query!(
        "INSERT OR IGNORE INTO projects (user_id, project_key, name, path_hint, auto_discovered, first_seen_at, last_seen_at, created_at, updated_at)
         VALUES ({uid}, {project_key}, {project_key}, {hint_val}, 1, {now}, {now}, {now}, {now})"
    )
    .insert()
    .await?;

    Project::first_where(Project::user_id.eq(user_id) & Project::project_key.eq(project_key)).await
}

fn extract_bearer_token(request: &Request) -> Option<&str> {
    let header = request.header(AUTHORIZATION)?;
    let (scheme, token) = header.split_once(' ')?;
    if !scheme.eq_ignore_ascii_case("bearer") {
        return None;
    }
    let trimmed = token.trim();
    if trimmed.is_empty() { None } else { Some(trimmed) }
}

fn find_query_param(query: &str, key: &str) -> Option<String> {
    url::form_urlencoded::parse(query.as_bytes()).find_map(|(k, v)| (k == key).then(|| v.into_owned()))
}

/// Recognizes the known agents by their `User-Agent`, for clients that do not name themselves.
fn infer_agent_from_user_agent(user_agent: Option<&str>) -> Option<String> {
    let lower = user_agent?.to_ascii_lowercase();
    let known = [
        ("claude", "claude-code"),
        ("codex", "codex"),
        ("cursor", "cursor"),
        ("opencode", "opencode"),
        ("antigravity", "antigravity"),
        ("t3", "t3-code"),
    ];

    known
        .into_iter()
        .find(|(marker, _)| lower.contains(marker))
        .map(|(_, agent)| agent.to_owned())
}

fn unauthorized_response(message: &str) -> Response {
    Response::new((
        StatusCode::UNAUTHORIZED,
        [(WWW_AUTHENTICATE, "Bearer")],
        Json(json!({ "error": message })),
    ))
}
