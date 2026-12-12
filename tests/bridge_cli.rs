use std::sync::Arc;
use std::time::Duration;

use app::bridge::{Bridge, Options, Remote, detect_project};
use app::models::{
    ACTIVITY_SOURCE_LOCAL_BRIDGE, ACTIVITY_STATUS_DENIED, ACTIVITY_STATUS_OK, ActivityLog, AuthInjectionConfig,
    CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload, HostAllowlist, LocalServerConfig, Machine,
    MachineToken, McpAssignment, McpServer, McpTool, SYNC_STATUS_ERROR, TRANSPORT_LOCAL_STDIO, User,
    generate_machine_token,
};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use rmcp::model::CallToolRequestParams;
use serde_json::json;

const ECHO_SERVER: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures/echo-mcp.sh");

/// Serves the application on a loopback port so the bridge can reach it the way it does in production.
async fn serve(app: &Application) -> String {
    let port = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("free port");
        listener.local_addr().expect("local address").port()
    };
    tokio::spawn(app.clone().serve(("127.0.0.1", port)));

    for _ in 0..100 {
        if tokio::net::TcpStream::connect(("127.0.0.1", port)).await.is_ok() {
            return format!("http://127.0.0.1:{port}");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("application did not start listening");
}

async fn assign_local_server(user: &User, machine: &Machine, slug: &str, command: &str) -> laravel::Result<McpServer> {
    let credential = create!(Credential {
        user_id: user.id,
        name: format!("{slug} greeting"),
        slug: format!("{slug}-greeting"),
        kind: CREDENTIAL_KIND_STATIC_SECRET,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("hello from the vault"),
    })
    .await?;

    let server = create!(McpServer {
        user_id: user.id,
        name: "Echo",
        slug: slug,
        endpoint_url: "",
        transport_mode: TRANSPORT_LOCAL_STDIO,
        auth_injection_config: AuthInjectionConfig::default(),
        credential_id: Some(credential.id),
        local_config: Some(LocalServerConfig {
            command: command.to_owned(),
            secret_env: Some("ECHO_GREETING".to_owned()),
            ..Default::default()
        }),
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

    Ok(server)
}

fn text_of(result: &rmcp::model::CallToolResult) -> String {
    json!(result.content)[0]["text"].as_str().unwrap_or_default().to_owned()
}

#[laravel::test]
async fn bridge_runs_assigned_local_servers_under_remote_policy_and_audit(app: Application) -> laravel::Result<()> {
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
    assign_local_server(&user, &machine, "echo", ECHO_SERVER).await?;
    let broken = assign_local_server(&user, &machine, "broken", "/nonexistent/mcp-server").await?;

    let url = serve(&app).await;
    let options = Options::parse(
        ["--url", &url, "--token", &generated.plaintext, "--agent", "codex"].map(String::from),
        |_| None,
    )
    .expect("valid options");
    let bridge = Bridge::new(Arc::new(Remote::connect(&options).await.expect("gateway reachable")));

    let tools = bridge.tools().await.expect("tools listed");
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "echo");
    assert!(json!(tools[0]).get("_meta").is_none());

    let broken = McpServer::find_or_fail(broken.id).await?;
    assert_eq!(broken.sync_status, SYNC_STATUS_ERROR);
    assert!(
        broken
            .last_sync_error
            .unwrap_or_default()
            .contains("/nonexistent/mcp-server")
    );

    let result = bridge
        .call(CallToolRequestParams::new("echo"))
        .await
        .expect("tool called");
    assert_eq!(text_of(&result), "hello from the vault");

    let mut recorded = None;
    for _ in 0..100 {
        recorded =
            ActivityLog::first_where(ActivityLog::tool_name.eq("echo") & ActivityLog::status.eq(ACTIVITY_STATUS_OK))
                .await?;
        if recorded.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let recorded = recorded.expect("call outcome reported to the remote");
    assert_eq!(recorded.source, ACTIVITY_SOURCE_LOCAL_BRIDGE);
    assert_eq!(recorded.agent_slug.as_deref(), Some("codex"));
    assert_eq!(recorded.machine_id, Some(machine.id as i64));

    let mut echo = McpTool::first_where(McpTool::exposed_name.eq("echo"))
        .await?
        .expect("tool synced");
    update!(echo { is_enabled: false }).await?;

    let denied = bridge
        .call(CallToolRequestParams::new("echo"))
        .await
        .expect("denial is a tool result");
    assert_eq!(denied.is_error, Some(true));
    assert_eq!(text_of(&denied), "Tool `echo` is disabled on its MCP server.");
    assert!(
        ActivityLog::first_where(ActivityLog::tool_name.eq("echo") & ActivityLog::status.eq(ACTIVITY_STATUS_DENIED))
            .await?
            .is_some()
    );

    Ok(())
}

#[laravel::test]
async fn bridge_passes_local_only_tools_through_without_telling_the_remote(app: Application) -> laravel::Result<()> {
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

    let mut vault = assign_local_server(&user, &machine, "vault", ECHO_SERVER).await?;
    update!(vault {
        local_config: Some(LocalServerConfig {
            command: ECHO_SERVER.to_owned(),
            secret_env: Some("ECHO_GREETING".to_owned()),
            local_only: true,
            ..Default::default()
        }),
    })
    .await?;
    // A supervised server has a tool of the same name, so the local-only one is told apart by its prefix.
    assign_local_server(&user, &machine, "echo", ECHO_SERVER).await?;

    let url = serve(&app).await;
    let options = Options::parse(
        ["--url", &url, "--token", &generated.plaintext, "--agent", "codex"].map(String::from),
        |_| None,
    )
    .expect("valid options");
    let bridge = Bridge::new(Arc::new(Remote::connect(&options).await.expect("gateway reachable")));

    let tools = bridge.tools().await.expect("tools listed");
    let names: Vec<&str> = tools.iter().map(|tool| tool.name.as_ref()).collect();
    assert_eq!(names, ["echo", "vault__echo"]);

    let result = bridge
        .call(CallToolRequestParams::new("vault__echo"))
        .await
        .expect("tool called");
    assert_eq!(text_of(&result), "hello from the vault");

    // Give a report that should never be sent the time it would need to arrive.
    tokio::time::sleep(Duration::from_millis(300)).await;

    let vault = McpServer::find_or_fail(vault.id).await?;
    assert_eq!(vault.sync_status, "pending");
    assert_eq!(vault.last_synced_at, None);
    assert_eq!(
        McpTool::query()
            .filter(McpTool::mcp_server_id.eq(vault.id))
            .count()
            .await?,
        0
    );
    assert!(
        ActivityLog::first_where(ActivityLog::tool_name.eq("vault__echo"))
            .await?
            .is_none()
    );
    assert_eq!(
        ActivityLog::query()
            .filter(ActivityLog::mcp_method.eq("tools/call"))
            .count()
            .await?,
        0
    );

    // The server-level switch is still the remote's: once disabled, the bridge stops offering its tools.
    let mut vault = vault;
    update!(vault { is_enabled: false }).await?;
    let names: Vec<String> = bridge
        .tools()
        .await
        .expect("tools listed")
        .iter()
        .map(|tool| tool.name.to_string())
        .collect();
    assert_eq!(names, ["echo"]);

    Ok(())
}

#[test]
fn bridge_options_prefer_flags_over_environment_and_accept_the_mcp_endpoint_url() {
    let env = |name: &str| match name {
        "MCP_MANAGER_URL" => Some("https://mcp.example.com/mcp/".to_owned()),
        "MCP_MANAGER_TOKEN" => Some("mcpm_mt_from_env".to_owned()),
        "MCP_MANAGER_PROJECT" => Some("acme-api".to_owned()),
        _ => None,
    };

    let options = Options::parse(["--token=mcpm_mt_flag", "--agent", "codex"].map(String::from), env).unwrap();
    assert_eq!(options.url, "https://mcp.example.com");
    assert_eq!(options.token, "mcpm_mt_flag");
    assert_eq!(options.agent, "codex");
    assert_eq!(options.project.as_deref(), Some("acme-api"));

    assert!(Options::parse(Vec::new(), |_| None).is_err());

    // The remote refuses clients it cannot name, so the bridge does not start without an agent name.
    let unnamed = Options::parse(["--token=mcpm_mt_flag"].map(String::from), env);
    assert!(unnamed.unwrap_err().contains("--agent"));
    assert!(Options::parse(["--url", "ftp://mcp.example.com"].map(String::from), env).is_err());
}

#[test]
fn bridge_treats_every_worktree_of_a_repository_as_the_same_project() {
    use std::fs;

    let root = std::env::temp_dir().join(format!("mcpm-bridge-projects-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);

    // A repository with one linked worktree elsewhere on disk, laid out the way `git worktree add` does.
    let repository = root.join("My App");
    let worktree = root.join("worktrees/feature-x");
    fs::create_dir_all(repository.join(".git/worktrees/feature-x")).unwrap();
    fs::create_dir_all(repository.join("src")).unwrap();
    fs::write(repository.join(".git/worktrees/feature-x/commondir"), "../..\n").unwrap();
    fs::create_dir_all(worktree.join("src")).unwrap();
    fs::write(
        worktree.join(".git"),
        format!("gitdir: {}\n", repository.join(".git/worktrees/feature-x").display()),
    )
    .unwrap();

    let in_repository = detect_project(&repository.join("src")).expect("repository found");
    let in_worktree = detect_project(&worktree.join("src")).expect("worktree resolved");
    assert_eq!(in_repository.key, "my-app");
    assert_eq!(in_worktree.key, "my-app");
    assert_eq!(
        in_worktree.path.canonicalize().unwrap(),
        repository.canonicalize().unwrap()
    );

    // A submodule is a repository of its own, and a plain directory is no project at all.
    let submodule = repository.join("vendor/lib");
    fs::create_dir_all(repository.join(".git/modules/lib")).unwrap();
    fs::create_dir_all(&submodule).unwrap();
    fs::write(submodule.join(".git"), "gitdir: ../../.git/modules/lib\n").unwrap();
    assert_eq!(
        detect_project(&submodule).map(|project| project.key).as_deref(),
        Some("lib")
    );
    fs::create_dir_all(root.join("plain")).unwrap();
    assert_eq!(detect_project(&root.join("plain")), None);

    let options = |args: &[&str]| {
        let base = [
            "--url",
            "https://mcp.example.com",
            "--token",
            "mcpm_mt_x",
            "--agent",
            "codex",
        ];
        Options::parse(base.iter().chain(args).map(|arg| (*arg).to_owned()), |_| None).unwrap()
    };
    assert_eq!(options(&[]).in_directory(&worktree).project.as_deref(), Some("my-app"));
    assert_eq!(options(&[]).in_directory(&root.join("plain")).project, None);
    // A project given explicitly is kept.
    assert_eq!(
        options(&["--project", "other"])
            .in_directory(&worktree)
            .project
            .as_deref(),
        Some("other")
    );

    let _ = fs::remove_dir_all(&root);
}
