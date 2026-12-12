use app::models::{AuthInjectionConfig, Machine, McpAssignment, McpServer, McpTool, Project, User};
use app::services::policy::{PolicyInput, authorize_tool_call, resolve_effective_tools};
use laravel::model::{create, update};
use laravel::testing::prelude::*;
use serde_json::json;

async fn tracker(user: &User) -> laravel::Result<McpServer> {
    let server = create!(McpServer {
        user_id: user.id,
        name: "YouTrack",
        slug: "yt",
        endpoint_url: "https://yt.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    for (name, is_enabled) in [("get_issue", true), ("delete_issue", false)] {
        create!(McpTool {
            user_id: user.id,
            mcp_server_id: server.id,
            upstream_name: name,
            exposed_name: name,
            raw_definition: json!({ "name": name, "inputSchema": { "type": "object" } }),
            is_enabled: is_enabled,
            last_seen_at: laravel::now(),
        })
        .await?;
    }

    Ok(server)
}

async fn tool_names(user: &User, machine: &Machine, project: Option<&Project>) -> laravel::Result<Vec<String>> {
    let tools = resolve_effective_tools(&PolicyInput {
        user_id: user.id,
        machine_id: machine.id,
        project_id: project.map(|project| project.id),
    })
    .await?;

    Ok(tools.into_iter().map(|tool| tool.exposed_name).collect())
}

#[laravel::test]
async fn tools_reach_an_agent_through_machine_and_project_assignments_of_their_server(
    _app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let laptop = Machine::factory().for_(Machine::user, &user).create().await?;
    let devbox = Machine::factory().for_(Machine::user, &user).create().await?;
    let api = Project::factory().for_(Project::user, &user).create().await?;
    let website = Project::factory().for_(Project::user, &user).create().await?;
    let mut server = tracker(&user).await?;

    // Unassigned, the server reaches nobody.
    assert!(tool_names(&user, &laptop, None).await?.is_empty());

    // Assigned to the laptop, its enabled tools are there in every project; the devbox still has none.
    create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: Some(laptop.id),
        project_id: None::<u64>,
    })
    .await?;
    assert_eq!(tool_names(&user, &laptop, None).await?, ["get_issue"]);
    assert_eq!(tool_names(&user, &laptop, Some(&api)).await?, ["get_issue"]);
    assert!(tool_names(&user, &devbox, None).await?.is_empty());

    // A project assignment brings the server to every machine working on that project...
    let mut on_api = create!(McpAssignment {
        user_id: user.id,
        mcp_server_id: Some(server.id),
        custom_tool_id: None::<u64>,
        machine_id: None::<u64>,
        project_id: Some(api.id),
    })
    .await?;
    assert_eq!(tool_names(&user, &devbox, Some(&api)).await?, ["get_issue"]);
    assert!(tool_names(&user, &devbox, Some(&website)).await?.is_empty());

    // ...and switched off, it keeps even a machine-wide server out of that project.
    update!(on_api { is_enabled: false }).await?;
    assert!(tool_names(&user, &laptop, Some(&api)).await?.is_empty());
    assert_eq!(tool_names(&user, &laptop, Some(&website)).await?, ["get_issue"]);

    let on_laptop = PolicyInput {
        user_id: user.id,
        machine_id: laptop.id,
        project_id: None,
    };
    assert!(authorize_tool_call(&on_laptop, "get_issue").await?.is_ok());

    // A tool is on or off on its server, for every machine and project alike.
    let denied = authorize_tool_call(&on_laptop, "delete_issue").await?;
    assert_eq!(
        denied.err().map(|denial| denial.message()).as_deref(),
        Some("Tool `delete_issue` is disabled on its MCP server.")
    );

    // The server's own switch takes all of its tools away.
    update!(server { is_enabled: false }).await?;
    assert!(tool_names(&user, &laptop, None).await?.is_empty());
    assert!(authorize_tool_call(&on_laptop, "get_issue").await?.is_err());

    Ok(())
}

#[laravel::test]
async fn servers_are_added_to_a_machine_or_project_and_switched_off_per_project(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let project = Project::factory().for_(Project::user, &user).create().await?;
    let server = tracker(&user).await?;

    app.post("/assignments")
        .acting_as(&user)
        .json(json!({ "mcp_server_id": server.id, "machine_id": machine.id }))
        .await
        .assert_redirect();
    app.post("/assignments")
        .acting_as(&user)
        .json(json!({ "mcp_server_id": server.id, "project_id": project.id }))
        .await
        .assert_redirect();

    // Adding the same server to the same place twice is refused.
    app.post("/assignments")
        .acting_as(&user)
        .json(json!({ "mcp_server_id": server.id, "machine_id": machine.id }))
        .await
        .assert_invalid(&["mcp_server_id"]);

    let on_machine = McpAssignment::first_where(McpAssignment::machine_id.eq(machine.id))
        .await?
        .expect("machine assignment created");
    let on_project = McpAssignment::first_where(McpAssignment::project_id.eq(project.id))
        .await?
        .expect("project assignment created");
    assert!(on_machine.is_enabled && on_project.is_enabled);

    app.patch(format!("/assignments/{}", on_project.id))
        .acting_as(&user)
        .json(json!({ "is_enabled": false }))
        .await
        .assert_redirect();
    assert!(!McpAssignment::find_or_fail(on_project.id).await?.is_enabled);

    // A machine assignment has no off position; it is removed instead.
    app.patch(format!("/assignments/{}", on_machine.id))
        .acting_as(&user)
        .json(json!({ "is_enabled": false }))
        .await
        .assert_not_found();

    let stranger = User::factory().create().await?;
    app.delete(format!("/assignments/{}", on_machine.id))
        .acting_as(&stranger)
        .await
        .assert_not_found();
    app.post("/assignments")
        .acting_as(&stranger)
        .json(json!({ "mcp_server_id": server.id, "machine_id": machine.id }))
        .await
        .assert_invalid(&["mcp_server_id"]);

    app.delete(format!("/assignments/{}", on_machine.id))
        .acting_as(&user)
        .await
        .assert_redirect();
    assert!(McpAssignment::find(on_machine.id).await?.is_none());

    Ok(())
}
