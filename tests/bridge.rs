use app::models::{
    ACTIVITY_SOURCE_LOCAL_BRIDGE, ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_ERROR, ACTIVITY_STATUS_OK, AGENT_FILTER_ALL,
    ActivityLog, AgentSlugList, AuthInjectionConfig, CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload,
    HostAllowlist, LocalServerConfig, Machine, MachineToken, McpAssignment, McpServer, McpTool, SYNC_STATUS_ERROR,
    SYNC_STATUS_OK, TRANSPORT_LOCAL_STDIO, User, generate_machine_token,
};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use serde_json::{Value, json};

struct Device {
    user: User,
    machine: Machine,
    authorization: String,
}

async fn device() -> laravel::Result<Device> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let generated = generate_machine_token();
    create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Bridge",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;

    Ok(Device {
        user,
        machine,
        authorization: format!("Bearer {}", generated.plaintext),
    })
}

async fn local_server(device: &Device, slug: &str) -> laravel::Result<McpServer> {
    let server = create!(McpServer {
        user_id: device.user.id,
        name: "Local Notes",
        slug: slug,
        endpoint_url: "",
        transport_mode: TRANSPORT_LOCAL_STDIO,
        auth_injection_config: AuthInjectionConfig::default(),
        local_config: Some(LocalServerConfig {
            command: "notes-mcp".to_owned(),
            args: vec!["--stdio".to_owned()],
            ..Default::default()
        }),
    })
    .await?;

    create!(McpAssignment {
        user_id: device.user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: Some(device.machine.id),
        project_id: None::<u64>,
        is_enabled: true,
        agent_filter_mode: AGENT_FILTER_ALL,
        agent_filter_list: AgentSlugList::default(),
    })
    .await?;

    Ok(server)
}

fn reported_tools() -> Value {
    json!({
        "protocol_version": "2025-06-18",
        "tools": [
            {
                "name": "search_notes",
                "description": "Search local notes",
                "inputSchema": { "type": "object", "properties": { "query": { "type": "string" } } }
            },
            {
                "name": "delete_note",
                "description": "Delete a local note",
                "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } } }
            }
        ]
    })
}

#[laravel::test]
async fn users_define_local_servers_with_a_command_environment_and_injected_credential(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let credential = create!(Credential {
        user_id: user.id,
        name: "Notes API key",
        slug: "notes-api-key",
        kind: CREDENTIAL_KIND_STATIC_SECRET,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("s3cr3t"),
    })
    .await?;

    app.post("/local-mcp-servers")
        .acting_as(&user)
        .form([
            ("name", "Local Notes"),
            ("command", "npx"),
            ("args_text", "-y\n@acme/notes-mcp\n--root=/Users/me/My Notes"),
            ("env_text", "NOTES_MODE=readonly\nLOG_LEVEL=debug"),
            ("secret_env", "NOTES_API_KEY"),
        ])
        .await
        .assert_invalid(&["credential_id"]);

    app.post("/local-mcp-servers")
        .acting_as(&user)
        .form([
            ("name", "Local Notes"),
            ("command", "npx"),
            ("args_text", "-y\n@acme/notes-mcp\n--root=/Users/me/My Notes"),
            ("env_text", "NOTES_MODE=readonly\nLOG_LEVEL=debug"),
            ("secret_env", "NOTES_API_KEY"),
            ("credential_id", &credential.id.to_string()),
        ])
        .await
        .assert_redirect();

    let server = McpServer::first_where(McpServer::user_id.eq(user.id))
        .await?
        .expect("local server created");
    let config = server.local_config.clone().expect("launch config stored");

    assert!(server.is_local());
    assert_eq!(server.slug, "local_notes");
    assert_eq!(server.credential_id, Some(credential.id));
    assert_eq!(config.command, "npx");
    assert_eq!(config.args, ["-y", "@acme/notes-mcp", "--root=/Users/me/My Notes"]);
    assert_eq!(config.env.get("NOTES_MODE").map(String::as_str), Some("readonly"));
    assert_eq!(config.secret_env.as_deref(), Some("NOTES_API_KEY"));

    app.patch(format!("/local-mcp-servers/{}", server.id))
        .acting_as(&user)
        .form([
            ("name", "Local Notes"),
            ("command", "notes-mcp"),
            ("args_text", ""),
            ("env_text", "BROKEN LINE"),
        ])
        .await
        .assert_invalid(&["env_text"]);

    app.patch(format!("/local-mcp-servers/{}", server.id))
        .acting_as(&user)
        .form([("name", "Notes"), ("command", "notes-mcp"), ("args_text", "")])
        .await
        .assert_redirect();

    let updated = McpServer::find_or_fail(server.id).await?;
    let config = updated.local_config.expect("launch config kept");
    assert_eq!(updated.name, "Notes");
    assert_eq!(config.command, "notes-mcp");
    assert!(config.args.is_empty());
    assert_eq!(config.secret_env.as_deref(), Some("NOTES_API_KEY"));

    let stranger = User::factory().create().await?;
    app.patch(format!("/local-mcp-servers/{}", server.id))
        .acting_as(&stranger)
        .form([("name", "Hijacked"), ("command", "rm")])
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn bridge_receives_launch_settings_only_for_local_servers_active_on_its_machine(
    app: Application,
) -> laravel::Result<()> {
    app.get("/bridge/servers").await.assert_unauthorized();

    let mut device = device().await?;
    let mut server = local_server(&device, "notes").await?;
    let credential = create!(Credential {
        user_id: device.user.id,
        name: "Notes API key",
        slug: "notes-api-key",
        kind: CREDENTIAL_KIND_STATIC_SECRET,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("s3cr3t"),
    })
    .await?;
    update!(server {
        credential_id: Some(credential.id),
        local_config: Some(LocalServerConfig {
            command: "notes-mcp".to_owned(),
            args: vec!["--stdio".to_owned()],
            secret_env: Some("NOTES_API_KEY".to_owned()),
            ..Default::default()
        }),
    })
    .await?;

    let other = self::device().await?;
    local_server(&other, "other_notes").await?;

    app.get("/bridge/servers")
        .header("authorization", &device.authorization)
        .await
        .assert_ok()
        .assert_header_contains("cache-control", "no-store")
        .assert_json_count_at("servers", 1)
        .assert_json(json!({
            "servers": [{
                "id": server.id,
                "slug": "notes",
                "command": "notes-mcp",
                "args": ["--stdio"],
                "env": { "NOTES_API_KEY": "s3cr3t" },
            }]
        }));

    let user = &mut device.user;
    update!(user { gateway_paused: true }).await?;
    app.get("/bridge/servers")
        .header("authorization", &device.authorization)
        .await
        .assert_ok()
        .assert_json_count_at("servers", 0);

    update!(user { gateway_paused: false }).await?;
    update!(server { is_enabled: false }).await?;
    app.get("/bridge/servers")
        .header("authorization", &device.authorization)
        .await
        .assert_ok()
        .assert_json_count_at("servers", 0);

    Ok(())
}

#[laravel::test]
async fn bridge_reports_local_tools_which_only_bridge_clients_are_offered(app: Application) -> laravel::Result<()> {
    let device = device().await?;
    let server = local_server(&device, "notes").await?;
    let outsider = self::device().await?;

    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &outsider.authorization)
        .json(reported_tools())
        .await
        .assert_not_found();

    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(reported_tools())
        .await
        .assert_ok()
        .assert_json_path("tool_count", 2);

    let synced = McpServer::find_or_fail(server.id).await?;
    assert_eq!(synced.sync_status, SYNC_STATUS_OK);
    assert_eq!(synced.detected_protocol_version.as_deref(), Some("2025-06-18"));
    assert!(
        McpTool::first_where(McpTool::exposed_name.eq("notes__search_notes"))
            .await?
            .is_some()
    );

    let list_tools = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} });

    let direct: Value = app
        .post("/mcp")
        .json(list_tools.clone())
        .header("authorization", &device.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok()
        .json();
    assert_eq!(direct["result"]["tools"].as_array().map(Vec::len), Some(0));

    let bridged: Value = app
        .post("/mcp")
        .json(list_tools)
        .header("authorization", &device.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .header("x-mcp-bridge", "1")
        .await
        .assert_ok()
        .json();
    let tools = bridged["result"]["tools"].as_array().expect("tools array");
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[1]["name"], json!("notes__search_notes"));
    assert_eq!(
        tools[1]["_meta"]["io.mcp-manager/local"],
        json!({ "server_id": server.id, "upstream_name": "search_notes" })
    );

    let direct_call: Value = app
        .post("/mcp")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "notes__search_notes", "arguments": { "query": "todo" } }
        }))
        .header("authorization", &device.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok()
        .json();
    assert_eq!(direct_call["result"]["isError"], json!(true));

    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(json!({ "error": "spawn notes-mcp: No such file or directory" }))
        .await
        .assert_ok();

    let failed = McpServer::find_or_fail(server.id).await?;
    assert_eq!(failed.sync_status, SYNC_STATUS_ERROR);
    assert!(failed.last_sync_error.unwrap_or_default().contains("No such file"));

    Ok(())
}

#[laravel::test]
async fn bridge_tool_calls_are_authorized_by_policy_and_recorded_with_their_outcome(
    app: Application,
) -> laravel::Result<()> {
    let device = device().await?;
    let server = local_server(&device, "notes").await?;
    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(reported_tools())
        .await
        .assert_ok();

    let mut delete_note = McpTool::first_where(McpTool::exposed_name.eq("notes__delete_note"))
        .await?
        .expect("tool synced");
    update!(delete_note { is_enabled: false }).await?;

    app.post("/bridge/tool-calls")
        .header("authorization", &device.authorization)
        .header("x-mcp-agent", "codex")
        .json(json!({ "tool": "notes__delete_note", "arguments": { "id": "42" } }))
        .await
        .assert_ok()
        .assert_json(json!({ "allowed": false, "reason": "Tool `notes__delete_note` is disabled by policy." }));

    let denied = ActivityLog::first_where(ActivityLog::tool_name.eq("notes__delete_note"))
        .await?
        .expect("denial logged");
    assert_eq!(denied.status, ACTIVITY_STATUS_DENIED);
    assert_eq!(denied.source, ACTIVITY_SOURCE_LOCAL_BRIDGE);

    let authorized: Value = app
        .post("/bridge/tool-calls")
        .header("authorization", &device.authorization)
        .header("x-mcp-agent", "codex")
        .json(json!({ "tool": "notes__search_notes", "arguments": { "query": "todo", "api_token": "hunter2" } }))
        .await
        .assert_ok()
        .assert_json(json!({
            "allowed": true,
            "server_id": server.id,
            "upstream_name": "search_notes",
        }))
        .json();
    let call_id = authorized["call_id"].as_u64().expect("call id");

    let open = ActivityLog::find_or_fail(call_id).await?;
    assert_eq!(open.status, ACTIVITY_STATUS_ERROR);
    assert_eq!(open.agent_slug.as_deref(), Some("codex"));
    assert_eq!(open.server_slug.as_deref(), Some("notes"));
    assert_eq!(
        open.request_summary,
        Some(json!({ "query": "todo", "api_token": "[REDACTED]" }))
    );

    let outsider = self::device().await?;
    app.patch(format!("/bridge/tool-calls/{call_id}"))
        .header("authorization", &outsider.authorization)
        .json(json!({ "status": "ok", "duration_ms": 1 }))
        .await
        .assert_not_found();

    app.patch(format!("/bridge/tool-calls/{call_id}"))
        .header("authorization", &device.authorization)
        .json(json!({ "status": "ok", "duration_ms": 87, "response_bytes": 512, "is_error": false }))
        .await
        .assert_no_content();

    let closed = ActivityLog::find_or_fail(call_id).await?;
    assert_eq!(closed.status, ACTIVITY_STATUS_OK);
    assert_eq!(closed.duration_ms, 87);
    assert_eq!(
        closed.response_summary,
        Some(json!({ "is_error": false, "bytes": 512 }))
    );

    app.patch(format!("/bridge/tool-calls/{call_id}"))
        .header("authorization", &device.authorization)
        .json(json!({ "status": "error", "error": "rewritten" }))
        .await
        .assert_not_found();

    Ok(())
}

#[laravel::test]
async fn local_tools_cannot_be_run_from_the_web_tool_tester(app: Application) -> laravel::Result<()> {
    let device = device().await?;
    let server = local_server(&device, "notes").await?;
    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(reported_tools())
        .await
        .assert_ok();
    let tool = McpTool::first_where(McpTool::exposed_name.eq("notes__search_notes"))
        .await?
        .expect("tool synced");

    app.post("/tool-executions")
        .acting_as(&device.user)
        .json(json!({ "target_kind": "mcp_tool", "target_id": tool.id, "arguments_json": "{}" }))
        .await
        .assert_status(409);

    Ok(())
}

#[laravel::test]
async fn local_only_servers_keep_their_tools_unknown_to_the_remote(app: Application) -> laravel::Result<()> {
    let device = device().await?;
    let server = local_server(&device, "notes").await?;

    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(reported_tools())
        .await
        .assert_ok();
    assert_eq!(
        McpTool::query()
            .filter(McpTool::mcp_server_id.eq(server.id))
            .count()
            .await?,
        2
    );

    // Ticking "local only" later must also drop what was reported before.
    app.patch(format!("/local-mcp-servers/{}", server.id))
        .acting_as(&device.user)
        .form([
            ("name", "Local Notes"),
            ("command", "notes-mcp"),
            ("args_text", "--stdio"),
            ("local_only", "on"),
        ])
        .await
        .assert_redirect();

    let private = McpServer::find_or_fail(server.id).await?;
    assert!(private.is_local_only());
    assert_eq!(private.detected_protocol_version, None);
    assert_eq!(
        McpTool::query()
            .filter(McpTool::mcp_server_id.eq(server.id))
            .count()
            .await?,
        0
    );

    app.get("/bridge/servers")
        .header("authorization", &device.authorization)
        .await
        .assert_ok()
        .assert_json(json!({ "servers": [{ "id": server.id, "command": "notes-mcp", "local_only": true }] }));

    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(reported_tools())
        .await
        .assert_not_found();
    app.put(format!("/bridge/servers/{}/tools", server.id))
        .header("authorization", &device.authorization)
        .json(json!({ "error": "spawn notes-mcp: No such file or directory" }))
        .await
        .assert_not_found();

    // Unticking the box makes the server report again.
    app.patch(format!("/local-mcp-servers/{}", server.id))
        .acting_as(&device.user)
        .form([
            ("name", "Local Notes"),
            ("command", "notes-mcp"),
            ("args_text", "--stdio"),
        ])
        .await
        .assert_redirect();
    assert!(!McpServer::find_or_fail(server.id).await?.is_local_only());

    Ok(())
}
