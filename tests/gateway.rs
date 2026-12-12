use std::sync::Arc;

use app::models::{
    ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_OK, ActivityLog, AuthInjectionConfig, Machine, MachineToken, McpAssignment,
    McpServer, McpTool, Project, User, generate_machine_token,
};
use axum::Router as AxumRouter;
use axum::extract::Request as AxumRequest;
use axum::response::IntoResponse;
use axum::routing::any;
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use rmcp::ErrorData as McpError;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Map, json};

#[derive(Clone)]
struct MockUpstream;

impl ServerHandler for MockUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mock-gw-upstream", "1.0.0"))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let schema = match json!({
            "type": "object",
            "properties": {
                "issue_id": { "type": "string" },
                "api_token": { "type": "string" }
            }
        }) {
            serde_json::Value::Object(m) => m,
            _ => Map::new(),
        };
        Ok(ListToolsResult::with_all_items(vec![Tool::new(
            "get_issue",
            "Fetch issue details",
            schema,
        )]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let id = request
            .arguments
            .as_ref()
            .and_then(|a| a.get("issue_id"))
            .and_then(|v| v.as_str())
            .unwrap_or("NONE");
        Ok(CallToolResult::success(vec![ContentBlock::text(format!("Issue {id} OK"))]).into())
    }
}

async fn spawn_upstream() -> (String, tokio::task::JoinHandle<()>) {
    let svc = StreamableHttpService::new(
        || Ok(MockUpstream),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default()
            .with_legacy_session_mode(false)
            .with_json_response(true),
    );
    let router = AxumRouter::new().route(
        "/mcp",
        any(move |req: AxumRequest| {
            let s = svc.clone();
            async move { s.handle(req).await.into_response() }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });
    (format!("http://{addr}/mcp"), handle)
}

fn app_allow_private() -> Application {
    app::testing::configure()
        .with_env("ALLOW_PRIVATE_UPSTREAM_URLS", "true")
        .create()
}

#[laravel::test(app = app_allow_private)]
async fn unified_mcp_gateway_handles_tools_list_call_kill_switches_auto_discovery_and_audit(
    app: Application,
) -> laravel::Result<()> {
    let (endpoint, handle) = spawn_upstream().await;

    // GET /mcp returns 405 Method Not Allowed; missing token returns 401 + WWW-Authenticate: Bearer.
    app.get("/mcp").await.assert_status(405);
    let unauth = app
        .post("/mcp")
        .json(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }))
        .header("accept", "application/json, text/event-stream")
        .await;
    unauth.assert_unauthorized();
    assert_eq!(unauth.header("www-authenticate"), Some("Bearer"));

    let mut user = User::factory().create().await?;
    let mut machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let generated = generate_machine_token();
    let token = create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Dev Laptop Token",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;

    let server = create!(McpServer {
        user_id: user.id,
        name: "YouTrack",
        slug: "yt",
        endpoint_url: &endpoint,
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    create!(McpTool {
        user_id: user.id,
        mcp_server_id: server.id,
        upstream_name: "get_issue",
        exposed_name: "yt__get_issue",
        raw_definition: json!({
            "name": "get_issue",
            "description": "Fetch issue details",
            "inputSchema": {
                "type": "object",
                "properties": { "issue_id": { "type": "string" } }
            }
        }),
        is_enabled: true,
        last_seen_at: laravel::now(),
    })
    .await?;

    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: Some(machine.id),
        project_id: None::<u64>,
        is_enabled: true,
    })
    .await?;

    let auth_header = format!("Bearer {}", generated.plaintext);

    let meta_2026 = json!({
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {}
    });

    // 1. tools/list succeeds with auto-discovered project `acme-api` and agent `codex` (MCP 2026-07-28).
    let list_resp = app
        .post("/mcp?agent=codex&project=ACME-API")
        .json(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": { "_meta": meta_2026 } }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/list")
        .await;
    list_resp.assert_ok();
    let list_json: serde_json::Value = list_resp.json();
    let listed_tools = list_json["result"]["tools"].as_array().expect("tools array");
    assert_eq!(listed_tools.len(), 1);
    assert_eq!(listed_tools[0]["name"], json!("yt__get_issue"));

    // Also verify 2025-11-25 clients work statelessly without Mcp-Method header or 2026 _meta.
    let list_2025 = app
        .post("/mcp?agent=codex&project=acme-api")
        .json(json!({ "jsonrpc": "2.0", "id": 10, "method": "tools/list", "params": {} }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await;
    list_2025.assert_ok();

    let discovered = Project::first_where(Project::user_id.eq(user.id) & Project::project_key.eq("acme-api"))
        .await?
        .expect("project auto-discovered");
    assert!(discovered.auto_discovered);

    // 2. tools/call routes to upstream, returns result, and writes redacted activity_log.
    let call_resp = app
        .post("/mcp?agent=codex&project=acme-api")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": {
                "_meta": meta_2026,
                "name": "yt__get_issue",
                "arguments": { "issue_id": "PROJ-42", "api_token": "should-be-redacted" }
            }
        }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "yt__get_issue")
        .await;
    call_resp.assert_ok();
    let call_json: serde_json::Value = call_resp.json();
    assert_eq!(call_json["result"]["isError"], json!(false));
    assert_eq!(call_json["result"]["content"][0]["text"], json!("Issue PROJ-42 OK"));

    let ok_log = ActivityLog::query()
        .filter(
            ActivityLog::user_id.eq(user.id as i64)
                & ActivityLog::mcp_method.eq("tools/call")
                & ActivityLog::status.eq(ACTIVITY_STATUS_OK),
        )
        .first()
        .await?
        .expect("ok activity log written");
    assert_eq!(ok_log.agent_slug.as_deref(), Some("codex"));
    assert_eq!(ok_log.project_key.as_deref(), Some("acme-api"));
    assert_eq!(ok_log.tool_name.as_deref(), Some("yt__get_issue"));
    let req_str = serde_json::to_string(&ok_log.request_summary)?;
    assert!(!req_str.contains("should-be-redacted"));
    assert!(req_str.contains("[REDACTED]"));

    // 3. Kill switch: pause gateway -> tools/list STILL succeeds, tools/call is denied & logged!
    update!(user { gateway_paused: true }).await?;

    let list_while_paused = app
        .post("/mcp?agent=codex&project=acme-api")
        .json(json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/list", "params": { "_meta": meta_2026 } }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/list")
        .await;
    list_while_paused.assert_ok();

    let call_while_paused = app
        .post("/mcp?agent=codex&project=acme-api")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "_meta": meta_2026, "name": "yt__get_issue", "arguments": { "issue_id": "PROJ-43" } }
        }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "yt__get_issue")
        .await;
    call_while_paused.assert_ok();
    let paused_json: serde_json::Value = call_while_paused.json();
    assert_eq!(paused_json["result"]["isError"], json!(true));
    assert!(
        paused_json["result"]["content"][0]["text"]
            .as_str()
            .unwrap_or("")
            .contains("paused")
    );

    let denied_count = ActivityLog::query()
        .filter(ActivityLog::user_id.eq(user.id as i64) & ActivityLog::status.eq(ACTIVITY_STATUS_DENIED))
        .count()
        .await?;
    assert_eq!(denied_count, 1);

    // Resume user, disable machine -> tools/call denied too.
    update!(user { gateway_paused: false }).await?;
    update!(machine { is_enabled: false }).await?;

    let call_disabled_machine = app
        .post("/mcp?agent=codex")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": { "_meta": meta_2026, "name": "yt__get_issue", "arguments": { "issue_id": "PROJ-44" } }
        }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "yt__get_issue")
        .await;
    call_disabled_machine.assert_ok();
    assert_eq!(call_disabled_machine.json()["result"]["isError"], json!(true));

    // 4. Tick flushes buffered last_used_at / last_seen_at!
    app.tick("flush-last-seen").await?;
    let flushed_token = MachineToken::find_or_fail(token.id).await?;
    assert!(flushed_token.last_used_at.is_some());
    let flushed_machine = Machine::find_or_fail(machine.id).await?;
    assert!(flushed_machine.last_seen_at.is_some());

    // 5. Activity log & Dashboard UI pages render & enforce tenant 404 isolation.
    app.get("/?window=24h&pivot=agent").acting_as(&user).await.assert_ok();
    app.get("/activity").acting_as(&user).await.assert_ok();
    app.get(format!("/activity/{}", ok_log.id))
        .acting_as(&user)
        .await
        .assert_ok();

    let bob = User::factory().create().await?;
    app.get(format!("/activity/{}", ok_log.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    // 6. Bound project token rejects mismatched ?project= key.
    update!(machine { is_enabled: true }).await?;
    let bound_gen = generate_machine_token();
    create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "CI Locked Token",
        token_prefix: bound_gen.prefix,
        token_hash: bound_gen.hash,
        bound_project_id: Some(discovered.id),
    })
    .await?;

    let mismatch_resp = app
        .post("/mcp?agent=codex&project=other-repo")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": { "_meta": meta_2026, "name": "yt__get_issue", "arguments": { "issue_id": "PROJ-45" } }
        }))
        .header("authorization", format!("Bearer {}", bound_gen.plaintext))
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2026-07-28")
        .header("mcp-method", "tools/call")
        .header("mcp-name", "yt__get_issue")
        .await;
    mismatch_resp.assert_ok();
    assert_eq!(mismatch_resp.json()["result"]["isError"], json!(true));

    // 7. Prune tick runs cleanly without deleting fresh logs.
    app.tick("prune-activity-logs").await?;
    assert!(ActivityLog::find(ok_log.id).await?.is_some());

    // 8. H1: Dashboard GROUP BY flow query works for all 3 pivots.
    app.get("/?window=7d&pivot=agent").acting_as(&user).await.assert_ok();
    app.get("/?window=7d&pivot=machine").acting_as(&user).await.assert_ok();
    app.get("/?window=7d&pivot=project").acting_as(&user).await.assert_ok();

    // 9. H2: Oversized caller tool_name is rejected and truncated to <= 255 chars in activity_logs.
    let huge_name = "a".repeat(5000);
    let huge_resp = app
        .post("/mcp?agent=codex")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 7,
            "method": "tools/call",
            "params": { "name": huge_name, "arguments": {} }
        }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await;
    huge_resp.assert_ok();
    assert_eq!(huge_resp.json()["result"]["isError"], json!(true));
    let latest_log = ActivityLog::query()
        .filter(ActivityLog::user_id.eq(user.id as i64))
        .order_by(ActivityLog::id.desc())
        .first()
        .await?
        .expect("denied huge tool logged");
    assert!(latest_log.tool_name.as_deref().unwrap_or("").len() <= 255);

    // 10. Browser Origin header is rejected with 403 (CSRF/DNS-rebinding defense).
    let origin_resp = app
        .post("/mcp?agent=codex")
        .json(json!({ "jsonrpc": "2.0", "id": 8, "method": "tools/list", "params": {} }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("origin", "https://evil.example.com")
        .await;
    origin_resp.assert_forbidden();

    // 11. M3: Disabled machine does NOT auto-discover new projects.
    update!(machine { is_enabled: false }).await?;
    app.post("/mcp?agent=codex&project=should-not-discover")
        .json(json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/list", "params": {} }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok();
    app.assert_database_missing(
        "projects",
        json!({ "user_id": user.id, "project_key": "should-not-discover" }),
    )
    .await;

    handle.abort();
    Ok(())
}

fn app_require_2026() -> Application {
    app::testing::configure().with_env("MCP_REQUIRE_2026", "true").create()
}

#[laravel::test(app = app_require_2026)]
async fn mcp_require_2026_rejects_missing_or_older_protocol_version(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let generated = generate_machine_token();
    create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Strict Token",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;
    let auth_header = format!("Bearer {}", generated.plaintext);

    // Missing header -> 400
    app.post("/mcp?agent=codex")
        .json(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .await
        .assert_status(400);

    // Older 2025 header -> 400
    app.post("/mcp?agent=codex")
        .json(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }))
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_status(400);

    Ok(())
}

#[laravel::test]
async fn prune_activity_logs_tick_deletes_rows_past_retention(app: Application) -> laravel::Result<()> {
    use std::time::Duration;

    let user = User::factory().create().await?;
    let old_ts: laravel::time::Timestamp = (laravel::now() - Duration::from_secs(120 * 86_400)).into();

    let old_log = create!(ActivityLog {
        user_id: user.id as i64,
        source: "mcp_gateway",
        mcp_method: "tools/call",
        status: ACTIVITY_STATUS_OK,
        duration_ms: 5,
        created_at: old_ts,
    })
    .await?;

    let fresh_log = create!(ActivityLog {
        user_id: user.id as i64,
        source: "mcp_gateway",
        mcp_method: "tools/call",
        status: ACTIVITY_STATUS_OK,
        duration_ms: 5,
        created_at: laravel::now(),
    })
    .await?;

    app.tick("prune-activity-logs").await?;

    assert!(ActivityLog::find(old_log.id).await?.is_none());
    assert!(ActivityLog::find(fresh_log.id).await?.is_some());

    Ok(())
}

#[laravel::test]
async fn gateway_turns_away_clients_that_do_not_name_their_agent(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let generated = generate_machine_token();
    let mut token = create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Laptop",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;
    let auth_header = format!("Bearer {}", generated.plaintext);
    let list_tools = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} });

    let unnamed = app
        .post("/mcp")
        .json(list_tools.clone())
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .header("user-agent", "some-http-client/1.0")
        .await;
    unnamed.assert_status(400);
    let body: serde_json::Value = unnamed.json();
    assert!(body["error"].as_str().unwrap_or_default().contains("?agent="));
    app.assert_database_count("activity_logs", 0).await;

    // A name in the URL, in the header, or a client the gateway recognizes is enough.
    for (path, header, value) in [
        ("/mcp?agent=My%20Agent", "x-unused", "1"),
        ("/mcp", "x-mcp-agent", "my-agent"),
        ("/mcp", "user-agent", "claude-code/2.1"),
    ] {
        app.post(path)
            .json(list_tools.clone())
            .header("authorization", &auth_header)
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .header(header, value)
            .await
            .assert_ok();
    }

    let named: Vec<Option<String>> = ActivityLog::query()
        .order_by(ActivityLog::id.asc())
        .get()
        .await?
        .into_iter()
        .map(|log| log.agent_slug)
        .collect();
    assert_eq!(
        named,
        ["my-agent", "my-agent", "claude-code"].map(|name| Some(name.to_owned()))
    );

    // A token locked to an agent names every client that uses it.
    update!(token {
        bound_agent_slug: Some("codex"),
    })
    .await?;
    app.post("/mcp")
        .json(list_tools)
        .header("authorization", &auth_header)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .header("user-agent", "some-http-client/1.0")
        .await
        .assert_ok();

    Ok(())
}
