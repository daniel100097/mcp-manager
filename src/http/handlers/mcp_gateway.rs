use axum::body::Body as AxumBody;
use http::header::{AUTHORIZATION, USER_AGENT, WWW_AUTHENTICATE};
use laravel::context::Context as LaravelContext;
use laravel::db;
use laravel::http::StatusCode;
use laravel::model::update;
use laravel::prelude::*;
use laravel::rate_limit::{self, Limit};
use serde_json::json;

use crate::config::services::PlatformConfig;
use crate::models::{Machine, MachineToken, Project, User, hash_token, normalize_agent_slug, normalize_project_key};
use crate::services::audit;
use crate::services::gateway::{self, GatewayContext};

const MAX_AUTO_DISCOVERED_PROJECTS_PER_USER: u64 = 500;
const MCP_GATEWAY_RATE_LIMIT_PER_MIN: u32 = 120;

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
    let client_ip = Some(request.ip().to_string());

    let Some(token_plaintext) = extract_bearer_token(&request) else {
        return Ok(unauthorized_response("Missing or malformed Bearer machine token."));
    };

    if !token_plaintext.starts_with("mcpm_mt_") {
        return Ok(unauthorized_response("Invalid machine token format."));
    }

    let token_hash = hash_token(token_plaintext);
    let Some(token) = MachineToken::first_where(MachineToken::token_hash.eq(&token_hash)).await? else {
        return Ok(unauthorized_response("Invalid machine token."));
    };

    let now: laravel::time::Timestamp = laravel::now().into();
    if token.revoked_at.is_some() {
        return Ok(unauthorized_response("This machine token has been revoked."));
    }
    if let Some(expires_at) = &token.expires_at
        && expires_at <= &now
    {
        return Ok(unauthorized_response("This machine token has expired."));
    }

    // Per-token rate limit (120 req/min).
    let limit = Limit::per_minute(MCP_GATEWAY_RATE_LIMIT_PER_MIN);
    let rate_key = format!("mcp_gateway_token:{}", token.id);
    if rate_limit::attempt(&rate_key, limit).await?.is_err() {
        return Ok(Response::new((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "error": "Rate limit exceeded for this machine token." })),
        )));
    }

    // Uncached per-request lookup of User (gateway_paused) & Machine (is_enabled) per SPEC §7.1.
    let Some(user) = User::find(token.user_id).await? else {
        return Ok(unauthorized_response("Token owner no longer exists."));
    };
    let Some(machine) = Machine::first_where(Machine::id.eq(token.machine_id) & Machine::user_id.eq(user.id)).await?
    else {
        return Ok(unauthorized_response("Token machine no longer exists."));
    };

    // Enforce optional MCP_REQUIRE_2026 strictness if configured.
    if laravel::config().section::<PlatformConfig>().mcp_require_2026
        && let Some(ver) = request.header("mcp-protocol-version")
        && !ver.starts_with("2026-")
    {
        return Ok(Response::new((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "This gateway requires MCP protocol version 2026-07-28 or newer." })),
        )));
    }

    // Resolve agent identity without consuming body (SPEC §5.2):
    // 1. bound_agent_slug -> 2. X-MCP-Agent -> 3. ?agent= -> 4. User-Agent heuristic -> "unknown"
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
    let agent_slug = if let Some(bound) = token.bound_agent_slug.clone() {
        bound
    } else if let Some(h) = header_agent.as_deref().and_then(normalize_agent_slug) {
        h
    } else if let Some(q) = query_agent.as_deref().and_then(normalize_agent_slug) {
        q
    } else {
        infer_agent_from_user_agent(user_agent.as_deref())
    };

    // Resolve project context (SPEC §5.2):
    // - If token.bound_project_id is set, always use that project; flag conflict if caller asks for another key.
    // - Otherwise normalize X-MCP-Project / ?project=, look up, or atomically auto-discover when allowed.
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
    } else if let Some(key) = caller_project_key {
        match resolve_or_auto_discover_project(user.id, &machine, &key, header_project_path.as_deref()).await? {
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

    let gw_ctx = GatewayContext {
        user_id: user.id,
        machine_id: machine.id,
        machine_name: machine.name,
        machine_token_id: token.id,
        project_id,
        project_key,
        project_conflict,
        project_key_ignored,
        agent_slug,
        agent_raw,
        client_ip,
        gateway_paused: user.gateway_paused,
        machine_is_enabled: machine.is_enabled,
    };

    let mut http_req = request.into_http();
    http_req.extensions_mut().insert(gw_ctx);

    let laravel_ctx = LaravelContext::current().expect("Laravel context must be active");
    let service = gateway::build_request_gateway_service(laravel_ctx);
    let http_resp = service.handle(http_req).await;

    let converted = http_resp.map(AxumBody::new);
    Ok(Response::from_http(converted))
}

async fn resolve_or_auto_discover_project(
    user_id: u64,
    machine: &Machine,
    project_key: &str,
    path_hint: Option<&str>,
) -> laravel::Result<Option<Project>> {
    if let Some(mut existing) =
        Project::first_where(Project::user_id.eq(user_id) & Project::project_key.eq(project_key)).await?
    {
        if let Some(hint) = path_hint
            && existing.path_hint.as_deref() != Some(hint)
        {
            let _ = update!(existing { path_hint: Some(hint) }).await;
        }
        return Ok(Some(existing));
    }

    if !machine.allow_project_auto_discovery {
        return Ok(None);
    }

    let auto_count = Project::query()
        .filter(Project::user_id.eq(user_id) & Project::auto_discovered.eq(true))
        .count()
        .await?;
    if auto_count >= MAX_AUTO_DISCOVERED_PROJECTS_PER_USER {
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

fn infer_agent_from_user_agent(ua: Option<&str>) -> String {
    let Some(ua) = ua else {
        return "unknown".to_owned();
    };
    let lower = ua.to_ascii_lowercase();
    if lower.contains("claude") {
        "claude-code".to_owned()
    } else if lower.contains("codex") {
        "codex".to_owned()
    } else if lower.contains("cursor") {
        "cursor".to_owned()
    } else if lower.contains("opencode") {
        "opencode".to_owned()
    } else if lower.contains("antigravity") {
        "antigravity".to_owned()
    } else if lower.contains("t3") {
        "t3-code".to_owned()
    } else {
        "unknown".to_owned()
    }
}

fn unauthorized_response(message: &str) -> Response {
    Response::new((
        StatusCode::UNAUTHORIZED,
        [(WWW_AUTHENTICATE, "Bearer")],
        Json(json!({ "error": message })),
    ))
}
