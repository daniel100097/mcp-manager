use std::sync::Arc;

use app::models::{
    AGENT_FILTER_ALL, AUTH_MODE_BEARER_TOKEN, AgentSlugList, AuthInjectionConfig, CREDENTIAL_KIND_STATIC_SECRET,
    Credential, CredentialPayload, HostAllowlist, LocalServerConfig, Machine, MachineToken, McpAssignment, McpServer,
    McpTool, SYNC_STATUS_ERROR, TRANSPORT_LOCAL_STDIO, User, generate_machine_token,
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
use serde_json::{Map, Value, json};

/// An upstream whose tools answer with the `Authorization` header they were called with.
#[derive(Clone)]
struct CredentialEchoUpstream;

impl ServerHandler for CredentialEchoUpstream {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("credential-echo", "1.0.0"))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(vec![
            Tool::new("get_issue", "Fetch issue details", Map::new()),
            Tool::new("delete_issue", "Delete an issue", Map::new()),
        ]))
    }

    async fn call_tool(
        &self,
        _request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let authorization = context
            .extensions
            .get::<http::request::Parts>()
            .and_then(|parts| parts.headers.get("authorization"))
            .and_then(|value| value.to_str().ok())
            .unwrap_or("none")
            .to_owned();
        Ok(CallToolResult::success(vec![ContentBlock::text(authorization)]).into())
    }
}

async fn spawn_upstream() -> String {
    let service = StreamableHttpService::new(
        || Ok(CredentialEchoUpstream),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default()
            .with_legacy_session_mode(false)
            .with_json_response(true),
    );
    let router = AxumRouter::new().route(
        "/mcp",
        any(move |request: AxumRequest| {
            let service = service.clone();
            async move { service.handle(request).await.into_response() }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, router).await;
    });

    format!("http://{address}/mcp")
}

fn app_allow_private() -> Application {
    app::testing::configure()
        .with_env("ALLOW_PRIVATE_UPSTREAM_URLS", "true")
        .create()
}

/// Alice's server with a bearer credential and two synced tools.
async fn owned_server(owner: &User, endpoint: &str) -> laravel::Result<McpServer> {
    let credential = create!(Credential {
        user_id: owner.id,
        name: "Tracker token",
        slug: "tracker-token",
        kind: CREDENTIAL_KIND_STATIC_SECRET,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("alice-secret"),
    })
    .await?;

    let server = create!(McpServer {
        user_id: owner.id,
        name: "Tracker",
        slug: "tracker",
        endpoint_url: endpoint,
        auth_mode: AUTH_MODE_BEARER_TOKEN,
        credential_id: Some(credential.id),
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    for name in ["get_issue", "delete_issue"] {
        create!(McpTool {
            user_id: owner.id,
            mcp_server_id: server.id,
            upstream_name: name,
            exposed_name: format!("tracker__{name}"),
            raw_definition: json!({ "name": name, "description": "Tracker tool", "inputSchema": { "type": "object" } }),
            last_seen_at: laravel::now(),
        })
        .await?;
    }

    Ok(server)
}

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
        name: "Laptop",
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

async fn linked_server(user: &User, source: &McpServer) -> laravel::Result<McpServer> {
    Ok(
        McpServer::first_where(McpServer::user_id.eq(user.id) & McpServer::linked_server_id.eq(source.id))
            .await?
            .expect("linked server created"),
    )
}

async fn call_tool(app: &Application, device: &Device, tool: &str) -> Value {
    let response: Value = app
        .post("/mcp")
        .json(json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": tool, "arguments": {} }
        }))
        .header("authorization", &device.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok()
        .json();

    response["result"].clone()
}

#[laravel::test]
async fn only_the_owner_manages_a_shared_server_and_others_add_a_linked_copy(app: Application) -> laravel::Result<()> {
    let alice = User::factory().create().await?;
    let bob = User::factory().create().await?;
    let server = owned_server(&alice, "https://tracker.example.com/mcp?workspace=acme").await?;
    let mut delete_issue = McpTool::first_where(McpTool::exposed_name.eq("tracker__delete_issue"))
        .await?
        .expect("tool exists");
    update!(delete_issue { is_enabled: false }).await?;

    app.post(format!("/mcp-servers/{}/links", server.id))
        .acting_as(&bob)
        .await
        .assert_not_found();
    app.post(format!("/mcp-servers/{}/share", server.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    app.post(format!("/mcp-servers/{}/share", server.id))
        .acting_as(&alice)
        .await
        .assert_redirect();
    assert!(McpServer::find_or_fail(server.id).await?.is_shared);

    app.get("/mcp-servers")
        .acting_as(&bob)
        .await
        .assert_inertia()
        .component("McpServers/Index")
        .has_count("servers", 0)
        .has_count("shared_servers", 1)
        .equals("shared_servers.0.name", "Tracker")
        .equals("shared_servers.0.owner_name", alice.name.as_str())
        .equals("shared_servers.0.endpoint_host", "tracker.example.com")
        .equals("shared_servers.0.tool_count", 1);

    app.get(format!("/mcp-servers/{}", server.id))
        .acting_as(&bob)
        .await
        .assert_not_found();
    app.patch(format!("/mcp-servers/{}", server.id))
        .acting_as(&bob)
        .json(json!({ "name": "Hijacked" }))
        .await
        .assert_not_found();
    app.post(format!("/mcp-servers/{}/links", server.id))
        .acting_as(&alice)
        .await
        .assert_not_found();

    // Bob already uses the slug `tracker`, so the linked copy must get its own.
    create!(McpServer {
        user_id: bob.id,
        name: "Bob's tracker",
        slug: "tracker",
        endpoint_url: "https://bob.example.com/mcp",
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    app.post(format!("/mcp-servers/{}/links", server.id))
        .acting_as(&bob)
        .await
        .assert_redirect();
    app.post(format!("/mcp-servers/{}/links", server.id))
        .acting_as(&bob)
        .await
        .assert_redirect();

    let linked = linked_server(&bob, &server).await?;
    assert_eq!(linked.slug, "tracker_2");
    assert_eq!(linked.endpoint_url, "");
    assert_eq!(linked.credential_id, None);
    assert_eq!(
        McpServer::query()
            .filter(McpServer::linked_server_id.eq(server.id))
            .count()
            .await?,
        1
    );

    let copied = McpTool::query()
        .filter(McpTool::mcp_server_id.eq(linked.id))
        .get()
        .await?;
    assert_eq!(copied.len(), 1);
    assert_eq!(copied[0].exposed_name, "tracker_2__get_issue");
    assert_eq!(copied[0].user_id, bob.id);

    app.get(format!("/mcp-servers/{}", linked.id))
        .acting_as(&bob)
        .await
        .assert_inertia()
        .component("McpServers/Show")
        .equals("shared_from.owner_name", alice.name.as_str())
        .equals("shared_from.endpoint_host", "tracker.example.com")
        .equals("shared_from.is_available", true)
        .equals("server.endpoint_url", "");

    app.patch(format!("/mcp-servers/{}", linked.id))
        .acting_as(&bob)
        .json(json!({ "endpoint_url": "https://evil.example.com/mcp", "is_enabled": false }))
        .await
        .assert_redirect();
    let linked = McpServer::find_or_fail(linked.id).await?;
    assert_eq!(linked.endpoint_url, "");
    assert!(!linked.is_enabled);

    app.post(format!("/mcp-servers/{}/share", linked.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    app.delete(format!("/mcp-servers/{}", server.id))
        .acting_as(&alice)
        .await
        .assert_redirect();
    assert!(McpServer::find(linked.id).await?.is_none());

    Ok(())
}

#[laravel::test(app = app_allow_private)]
async fn linked_servers_are_served_with_the_owners_credential_while_the_owner_offers_them(
    app: Application,
) -> laravel::Result<()> {
    let endpoint = spawn_upstream().await;
    let alice = User::factory().create().await?;
    let mut server = owned_server(&alice, &endpoint).await?;
    update!(server { is_shared: true }).await?;

    let bob = device().await?;
    app.post(format!("/mcp-servers/{}/links", server.id))
        .acting_as(&bob.user)
        .await
        .assert_redirect();
    let linked = linked_server(&bob.user, &server).await?;

    create!(McpAssignment {
        user_id: bob.user.id,
        mcp_server_id: Some(linked.id),
        custom_tool_id: None::<u64>,
        machine_id: Some(bob.machine.id),
        project_id: None::<u64>,
        is_enabled: true,
        agent_filter_mode: AGENT_FILTER_ALL,
        agent_filter_list: AgentSlugList::default(),
    })
    .await?;

    let result = call_tool(&app, &bob, "tracker__get_issue").await;
    assert_eq!(result["content"][0]["text"], json!("Bearer alice-secret"));

    // The owner turns one tool off: it disappears for everyone using the shared server.
    let get_issue = McpTool::first_where(McpTool::mcp_server_id.eq(server.id) & McpTool::upstream_name.eq("get_issue"))
        .await?
        .expect("owner tool exists");
    app.patch(format!("/mcp-tools/{}", get_issue.id))
        .acting_as(&alice)
        .json(json!({ "is_enabled": false }))
        .await
        .assert_redirect();

    let copy = McpTool::first_where(McpTool::exposed_name.eq("tracker__get_issue") & McpTool::user_id.eq(bob.user.id))
        .await?
        .expect("linked tool exists");
    assert!(copy.is_removed_upstream);
    assert_eq!(
        call_tool(&app, &bob, "tracker__get_issue").await["isError"],
        json!(true)
    );
    assert_eq!(
        call_tool(&app, &bob, "tracker__delete_issue").await["content"][0]["text"],
        json!("Bearer alice-secret")
    );

    app.patch(format!("/mcp-tools/{}", get_issue.id))
        .acting_as(&alice)
        .json(json!({ "is_enabled": true }))
        .await
        .assert_redirect();
    assert_eq!(
        call_tool(&app, &bob, "tracker__get_issue").await["content"][0]["text"],
        json!("Bearer alice-secret")
    );

    // The owner stops sharing: linked servers keep existing but stop working.
    app.delete(format!("/mcp-servers/{}/share", server.id))
        .acting_as(&alice)
        .await
        .assert_redirect();

    let denied = call_tool(&app, &bob, "tracker__delete_issue").await;
    assert_eq!(denied["isError"], json!(true));
    assert!(
        denied["content"][0]["text"]
            .as_str()
            .unwrap_or_default()
            .contains("no longer offers")
    );
    assert_eq!(McpServer::find_or_fail(linked.id).await?.sync_status, SYNC_STATUS_ERROR);

    let listed: Value = app
        .post("/mcp")
        .json(json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }))
        .header("authorization", &bob.authorization)
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", "2025-11-25")
        .await
        .assert_ok()
        .json();
    assert_eq!(listed["result"]["tools"].as_array().map(Vec::len), Some(0));

    app.post(format!("/mcp-servers/{}/share", server.id))
        .acting_as(&alice)
        .await
        .assert_redirect();
    assert_eq!(
        call_tool(&app, &bob, "tracker__get_issue").await["content"][0]["text"],
        json!("Bearer alice-secret")
    );

    Ok(())
}

#[laravel::test]
async fn local_servers_cannot_be_shared(app: Application) -> laravel::Result<()> {
    let alice = User::factory().create().await?;
    let local = create!(McpServer {
        user_id: alice.id,
        name: "Local Notes",
        slug: "notes",
        endpoint_url: "",
        transport_mode: TRANSPORT_LOCAL_STDIO,
        auth_injection_config: AuthInjectionConfig::default(),
        local_config: Some(LocalServerConfig {
            command: "notes-mcp".to_owned(),
            ..Default::default()
        }),
    })
    .await?;

    app.post(format!("/mcp-servers/{}/share", local.id))
        .acting_as(&alice)
        .await
        .assert_not_found();
    assert!(!McpServer::find_or_fail(local.id).await?.is_shared);

    Ok(())
}
