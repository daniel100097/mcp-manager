use app::models::{
    AGENT_FILTER_ALL, AGENT_FILTER_ALLOW_ONLY, AGENT_FILTER_DENY_ONLY, AgentSlugList, AuthInjectionConfig, Machine,
    McpAssignment, McpServer, McpTool, Project, ToolOverride, User,
};
use app::services::policy::{PolicyInput, authorize_tool_call, resolve_effective_tools};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use serde_json::json;

#[laravel::test]
async fn policy_resolves_machine_project_agent_and_tool_override_precedence(_app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let project_a = Project::factory().for_(Project::user, &user).create().await?;
    let project_b = Project::factory().for_(Project::user, &user).create().await?;

    let mut server = create!(McpServer {
        user_id: user.id,
        name: "YouTrack",
        slug: "yt",
        endpoint_url: "https://yt.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    let tool_read = create!(McpTool {
        user_id: user.id,
        mcp_server_id: server.id,
        upstream_name: "get_issue",
        exposed_name: "yt__get_issue",
        raw_definition: json!({ "name": "get_issue", "inputSchema": { "type": "object" } }),
        is_enabled: true,
        last_seen_at: laravel::now(),
    })
    .await?;

    let tool_delete = create!(McpTool {
        user_id: user.id,
        mcp_server_id: server.id,
        upstream_name: "delete_issue",
        exposed_name: "yt__delete_issue",
        raw_definition: json!({ "name": "delete_issue", "inputSchema": { "type": "object" } }),
        is_enabled: false,
        last_seen_at: laravel::now(),
    })
    .await?;

    // Assign server machine-wide, denying `codex`.
    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: Some(machine.id),
        project_id: None::<u64>,
        is_enabled: true,
        agent_filter_mode: AGENT_FILTER_DENY_ONLY,
        agent_filter_list: AgentSlugList(vec!["codex".to_owned()]),
    })
    .await?;

    // Suppress server on project_b.
    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: None::<u64>,
        project_id: Some(project_b.id),
        is_enabled: false,
        agent_filter_mode: AGENT_FILTER_ALL,
        agent_filter_list: AgentSlugList::default(),
    })
    .await?;

    // On project_a, explicitly allow `codex` only, and enable `delete_issue` override while disabling `get_issue` on machine.
    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: None::<u64>,
        project_id: Some(project_a.id),
        is_enabled: true,
        agent_filter_mode: AGENT_FILTER_ALLOW_ONLY,
        agent_filter_list: AgentSlugList(vec!["codex".to_owned()]),
    })
    .await?;

    create!(ToolOverride {
        user_id: user.id,
        machine_id: Some(machine.id),
        project_id: None::<u64>,
        mcp_tool_id: tool_read.id,
        is_enabled: false,
    })
    .await?;

    create!(ToolOverride {
        user_id: user.id,
        machine_id: None::<u64>,
        project_id: Some(project_a.id),
        mcp_tool_id: tool_delete.id,
        is_enabled: true,
    })
    .await?;

    // Machine-wide for claude-code: server allowed, tool_read overridden false on machine, tool_delete default false -> 0 tools.
    let tools_mach_claude = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: None,
        agent_slug: "claude-code".to_owned(),
    })
    .await?;
    assert!(tools_mach_claude.is_empty());

    // Machine-wide for codex: denied by machine deny_only filter -> 0 tools.
    let tools_mach_codex = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: None,
        agent_slug: "codex".to_owned(),
    })
    .await?;
    assert!(tools_mach_codex.is_empty());

    // Project A for codex: project assignment allows codex; project override enables tool_delete;
    // machine override disables tool_read -> exactly [yt__delete_issue]!
    let tools_proj_a_codex = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: Some(project_a.id),
        agent_slug: "codex".to_owned(),
    })
    .await?;
    assert_eq!(tools_proj_a_codex.len(), 1);
    assert_eq!(tools_proj_a_codex[0].exposed_name, "yt__delete_issue");

    // Project A for claude-code: project assignment is allow_only([codex]) -> 0 tools.
    assert!(
        authorize_tool_call(
            &PolicyInput {
                user_id: user.id,
                machine_id: machine.id,
                project_id: Some(project_a.id),
                agent_slug: "claude-code".to_owned(),
            },
            "yt__delete_issue",
        )
        .await?
        .is_err()
    );

    // Project B suppresses the machine-wide server -> 0 tools for everyone.
    let tools_proj_b = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: Some(project_b.id),
        agent_slug: "claude-code".to_owned(),
    })
    .await?;
    assert!(tools_proj_b.is_empty());

    // Global server kill-switch overrides everything.
    update!(server { is_enabled: false }).await?;
    let tools_disabled_server = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: Some(project_a.id),
        agent_slug: "codex".to_owned(),
    })
    .await?;
    assert!(tools_disabled_server.is_empty());

    Ok(())
}

#[laravel::test]
async fn servers_are_assigned_to_a_machine_for_all_agents_without_an_agent_list(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let server = create!(McpServer {
        user_id: user.id,
        name: "YouTrack",
        slug: "yt",
        endpoint_url: "https://yt.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    app.post("/assignments")
        .acting_as(&user)
        .json(json!({
            "mcp_server_id": server.id,
            "custom_tool_id": null,
            "machine_id": machine.id,
            "project_id": null,
            "is_enabled": true,
            "agent_filter_mode": "all",
            "agent_filter_list": "",
        }))
        .await
        .assert_redirect();

    let assignment = McpAssignment::first_where(McpAssignment::machine_id.eq(machine.id))
        .await?
        .expect("assignment created");
    assert_eq!(assignment.mcp_server_id, Some(server.id));
    assert_eq!(assignment.agent_filter_mode, AGENT_FILTER_ALL);
    assert!(assignment.agent_filter_list.is_empty());

    Ok(())
}
