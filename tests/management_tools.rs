use app::jobs::SyncMcpToolsJob;
use app::models::{
    ACTIVITY_STATUS_DENIED, ActivityLog, AuthInjectionConfig, CREDENTIAL_KIND_STATIC_SECRET, Credential,
    CredentialPayload, HostAllowlist, LocalServerConfig, Machine, MachineToken, McpAssignment, McpServer, McpTool,
    Project, TRANSPORT_LOCAL_STDIO, User, generate_machine_token,
};
use laravel::model::create;
use laravel::queue;
use laravel::testing::prelude::*;
use serde_json::{Value, json};

struct Agent {
    user: User,
    machine: Machine,
    authorization: String,
}

async fn agent() -> laravel::Result<Agent> {
    let user = User::factory().create().await?;
    let machine = create!(Machine {
        user_id: user.id,
        name: "Laptop",
        slug: "laptop",
    })
    .await?;
    let generated = generate_machine_token();
    create!(MachineToken {
        user_id: user.id,
        machine_id: machine.id,
        name: "Laptop",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
        bound_agent_slug: Some("codex"),
    })
    .await?;

    Ok(Agent {
        user,
        machine,
        authorization: format!("Bearer {}", generated.plaintext),
    })
}

async fn rpc(app: &Application, agent: &Agent, method: &str, params: Value) -> Value {
    let response: Value = app
        .post("/mcp")
        .json(json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params }))
        .header("authorization", &agent.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok()
        .json();

    response["result"].clone()
}

/// Calls a management tool and returns whether it failed together with its text answer.
async fn manage(app: &Application, agent: &Agent, tool: &str, arguments: Value) -> (bool, String) {
    let result = rpc(
        app,
        agent,
        "tools/call",
        json!({ "name": format!("mcp_manager__{tool}"), "arguments": arguments }),
    )
    .await;

    (
        result["isError"].as_bool().unwrap_or(false),
        result["content"][0]["text"].as_str().unwrap_or_default().to_owned(),
    )
}

async fn listed_tool_names(app: &Application, agent: &Agent) -> Vec<String> {
    rpc(app, agent, "tools/list", json!({})).await["tools"]
        .as_array()
        .map(|tools| {
            tools
                .iter()
                .filter_map(|tool| tool["name"].as_str().map(ToOwned::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

#[laravel::test]
async fn management_tools_exist_only_while_the_owner_has_switched_them_on(app: Application) -> laravel::Result<()> {
    let agent = agent().await?;

    assert!(listed_tool_names(&app, &agent).await.is_empty());
    let (failed, answer) = manage(&app, &agent, "get_setup", json!({})).await;
    assert!(failed);
    assert!(answer.contains("switched off"), "{answer}");
    let denied = ActivityLog::first_where(ActivityLog::tool_name.eq("mcp_manager__get_setup"))
        .await?
        .expect("refused call logged");
    assert_eq!(denied.status, ACTIVITY_STATUS_DENIED);

    app.post("/settings/agent-management")
        .acting_as(&agent.user)
        .await
        .assert_redirect();

    let names = listed_tool_names(&app, &agent).await;
    assert_eq!(names.len(), 9);
    assert!(names.iter().all(|name| name.starts_with("mcp_manager__")));
    let (failed, answer) = manage(&app, &agent, "get_setup", json!({})).await;
    assert!(!failed, "{answer}");
    let setup: Value = serde_json::from_str(&answer)?;
    assert_eq!(
        setup["this_connection"],
        json!({ "machine": "laptop", "project": null, "agent": "codex" })
    );

    app.delete("/settings/agent-management")
        .acting_as(&agent.user)
        .await
        .assert_redirect();
    assert!(listed_tool_names(&app, &agent).await.is_empty());

    Ok(())
}

#[laravel::test]
async fn agents_set_up_servers_and_store_secrets_they_can_not_read_back(app: Application) -> laravel::Result<()> {
    let sync_jobs = queue::fake();
    let agent = agent().await?;
    let mut user = agent.user.clone();
    laravel::model::update!(user {
        agent_management_enabled: true,
    })
    .await?;
    let project = create!(Project {
        user_id: agent.user.id,
        project_key: "acme-api",
        name: "Acme API",
    })
    .await?;

    let (failed, answer) = manage(
        &app,
        &agent,
        "create_remote_server",
        json!({
            "name": "Tracker",
            "endpoint_url": "https://tracker.example.com/mcp",
            "auth_mode": "bearer_token",
            "secret": "tracker-s3cr3t",
        }),
    )
    .await;
    assert!(!failed, "{answer}");
    assert!(!answer.contains("tracker-s3cr3t"));
    sync_jobs.assert_pushed::<SyncMcpToolsJob>();

    let server = McpServer::first_where(McpServer::slug.eq("tracker"))
        .await?
        .expect("server created");
    assert_eq!(server.user_id, agent.user.id);
    let credential = Credential::find_or_fail(server.credential_id.expect("secret stored as a credential")).await?;
    assert_eq!(credential.secret_payload.static_secret_value(), Some("tracker-s3cr3t"));

    // The secret is kept out of the activity log as well.
    let logged = ActivityLog::first_where(ActivityLog::tool_name.eq("mcp_manager__create_remote_server"))
        .await?
        .expect("call logged");
    assert_eq!(
        logged.request_summary.unwrap_or_default()["secret"],
        json!("[REDACTED]")
    );

    let (failed, _) = manage(
        &app,
        &agent,
        "create_remote_server",
        json!({ "name": "Tracker", "endpoint_url": "https://other.example.com/mcp" }),
    )
    .await;
    assert!(failed, "a second server with the same slug is refused");
    let (failed, _) = manage(
        &app,
        &agent,
        "create_remote_server",
        json!({ "name": "Internal", "endpoint_url": "http://10.0.0.5/mcp" }),
    )
    .await;
    assert!(failed, "the SSRF guard applies to agents too");

    let tool = create!(McpTool {
        user_id: agent.user.id,
        mcp_server_id: server.id,
        upstream_name: "get_issue",
        exposed_name: "get_issue",
        raw_definition: json!({ "name": "get_issue", "inputSchema": { "type": "object" } }),
        last_seen_at: laravel::now(),
    })
    .await?;

    let (failed, answer) = manage(
        &app,
        &agent,
        "assign",
        json!({ "server": "tracker", "machine": "laptop" }),
    )
    .await;
    assert!(!failed, "{answer}");
    let (failed, answer) = manage(
        &app,
        &agent,
        "assign",
        json!({ "server": "tracker", "project": "acme-api", "enabled": false }),
    )
    .await;
    assert!(!failed, "{answer}");
    let on_project = McpAssignment::first_where(McpAssignment::project_id.eq(project.id))
        .await?
        .expect("added to the project");
    assert!(!on_project.is_enabled);
    assert!(listed_tool_names(&app, &agent).await.contains(&"get_issue".to_owned()));

    let (failed, _) = manage(
        &app,
        &agent,
        "set_tool_enabled",
        json!({ "tool": "get_issue", "enabled": false }),
    )
    .await;
    assert!(!failed);
    assert!(!McpTool::find_or_fail(tool.id).await?.is_enabled);
    let (failed, _) = manage(
        &app,
        &agent,
        "set_server_enabled",
        json!({ "server": "tracker", "enabled": false }),
    )
    .await;
    assert!(!failed);
    assert!(!McpServer::find_or_fail(server.id).await?.is_enabled);

    let (failed, _) = manage(
        &app,
        &agent,
        "unassign",
        json!({ "server": "tracker", "machine": "laptop" }),
    )
    .await;
    assert!(!failed);
    assert!(
        McpAssignment::first_where(McpAssignment::machine_id.eq(agent.machine.id))
            .await?
            .is_none()
    );

    // Replacing a stored secret works by name and reveals neither the old nor the new value.
    let (failed, answer) = manage(
        &app,
        &agent,
        "set_credential",
        json!({ "name": "Tracker secret", "secret": "rotated-s3cr3t" }),
    )
    .await;
    assert!(!failed, "{answer}");
    assert!(answer.contains("replaced") && !answer.contains("s3cr3t"));
    let rotated = Credential::find_or_fail(credential.id).await?;
    assert_eq!(rotated.secret_payload.static_secret_value(), Some("rotated-s3cr3t"));

    let (_, setup) = manage(&app, &agent, "get_setup", json!({})).await;
    assert!(setup.contains("Tracker secret"));
    assert!(!setup.contains("s3cr3t"), "the setup lists credential names only");
    assert!(
        !setup.contains("tracker.example.com/mcp"),
        "only the endpoint host is shown"
    );

    Ok(())
}

#[laravel::test]
async fn agents_can_not_pull_stored_secrets_or_start_commands_on_other_machines(
    app: Application,
) -> laravel::Result<()> {
    let agent = agent().await?;
    let mut user = agent.user.clone();
    laravel::model::update!(user {
        agent_management_enabled: true,
    })
    .await?;
    create!(Machine {
        user_id: agent.user.id,
        name: "Build server",
        slug: "build-server",
    })
    .await?;
    create!(Project {
        user_id: agent.user.id,
        project_key: "acme-api",
        name: "Acme API",
    })
    .await?;

    let (failed, answer) = manage(
        &app,
        &agent,
        "create_local_server",
        json!({ "name": "Notes", "command": "notes-mcp", "args": ["--stdio"], "env": { "NOTES_DIR": "/tmp/notes" } }),
    )
    .await;
    assert!(!failed, "{answer}");
    let notes = McpServer::first_where(McpServer::slug.eq("notes"))
        .await?
        .expect("local server created");
    assert!(notes.is_local());
    let placed = McpAssignment::first_where(McpAssignment::mcp_server_id.eq(notes.id))
        .await?
        .expect("added to the agent's machine");
    assert_eq!(placed.machine_id, Some(agent.machine.id));

    // Its command may only be started where the agent already runs.
    for scope in [json!({ "machine": "build-server" }), json!({ "project": "acme-api" })] {
        let mut placement = scope;
        placement["server"] = json!("notes");
        let (failed, answer) = manage(&app, &agent, "assign", placement).await;
        assert!(failed);
        assert!(answer.contains("the machine this agent runs on"), "{answer}");
    }
    let (failed, answer) = manage(
        &app,
        &agent,
        "assign",
        json!({ "server": "notes", "machine": "laptop" }),
    )
    .await;
    assert!(!failed, "{answer}");

    // A local server that injects a stored secret would hand that secret to the agent's machine.
    let stored = create!(Credential {
        user_id: agent.user.id,
        name: "Vault key",
        slug: "vault-key",
        kind: CREDENTIAL_KIND_STATIC_SECRET,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("vault-s3cr3t"),
    })
    .await?;
    create!(McpServer {
        user_id: agent.user.id,
        name: "Vault",
        slug: "vault",
        endpoint_url: "",
        transport_mode: TRANSPORT_LOCAL_STDIO,
        auth_injection_config: AuthInjectionConfig::default(),
        credential_id: Some(stored.id),
        local_config: Some(LocalServerConfig {
            command: "vault-mcp".to_owned(),
            secret_env: Some("VAULT_KEY".to_owned()),
            ..Default::default()
        }),
    })
    .await?;
    let (failed, answer) = manage(
        &app,
        &agent,
        "assign",
        json!({ "server": "vault", "machine": "laptop" }),
    )
    .await;
    assert!(failed);
    assert!(answer.contains("web UI"), "{answer}");

    // Another account's servers are out of reach.
    let stranger = User::factory().create().await?;
    create!(McpServer {
        user_id: stranger.id,
        name: "Theirs",
        slug: "theirs",
        endpoint_url: "https://theirs.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;
    let (failed, _) = manage(
        &app,
        &agent,
        "set_server_enabled",
        json!({ "server": "theirs", "enabled": false }),
    )
    .await;
    assert!(failed);
    let (_, setup) = manage(&app, &agent, "get_setup", json!({})).await;
    assert!(!setup.contains("theirs"));

    Ok(())
}
