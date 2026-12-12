use std::sync::Arc;

use app::jobs::SyncMcpToolsJob;
use app::models::{
    AUTH_MODE_BEARER_TOKEN, AUTH_MODE_CUSTOM_HEADER, AUTH_MODE_QUERY_PARAM, AuthInjectionConfig, Credential,
    CredentialPayload, HostAllowlist, McpServer, McpTool, SYNC_STATUS_AUTH_REQUIRED, SYNC_STATUS_OK, User,
};
use axum::Router as AxumRouter;
use axum::extract::Request as AxumRequest;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::any;
use laravel::model::create;
use laravel::testing::prelude::*;
use rmcp::ErrorData as McpError;
use rmcp::handler::server::ServerHandler;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation, ListToolsResult,
    PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool, ToolAnnotations,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde_json::{Map, json};

#[derive(Clone)]
struct MockUpstreamMcp;

impl ServerHandler for MockUpstreamMcp {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("mock-upstream", "1.0.0"))
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        let echo_schema = match json!({
            "type": "object",
            "properties": {
                "message": { "type": "string" },
                "prefix": { "type": "string" }
            },
            "required": ["message"]
        }) {
            serde_json::Value::Object(map) => map,
            _ => Map::new(),
        };

        let long_schema = match json!({
            "type": "object",
            "properties": { "id": { "type": "string" } }
        }) {
            serde_json::Value::Object(map) => map,
            _ => Map::new(),
        };

        let echo_tool = Tool::new("echo-exact", "Echoes raw arguments verbatim", echo_schema)
            .with_annotations(ToolAnnotations::new().read_only(true));
        let long_tool = Tool::new(
            "search_all_project_issues_with_custom_fields_and_attachments",
            "Long tool name to test 40-char truncation",
            long_schema,
        );

        Ok(ListToolsResult::with_all_items(vec![echo_tool, long_tool]))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        if request.name == "echo-exact" {
            let args = serde_json::Value::Object(request.arguments.unwrap_or_default());
            return Ok(CallToolResult::success(vec![ContentBlock::text(args.to_string())]).into());
        }
        Ok(CallToolResult::error(vec![ContentBlock::text("unknown tool")]).into())
    }
}

#[derive(Clone)]
enum ExpectedAuth {
    Bearer(String),
    Header { name: String, value: String },
    QueryParam { key: String, value: String },
}

async fn spawn_mock_upstream(expected: ExpectedAuth) -> (String, tokio::task::JoinHandle<()>) {
    let config = StreamableHttpServerConfig::default()
        .with_legacy_session_mode(false)
        .with_json_response(true);

    let mcp_service =
        StreamableHttpService::new(|| Ok(MockUpstreamMcp), Arc::new(LocalSessionManager::default()), config);

    let expected = Arc::new(expected);
    let app = AxumRouter::new().route(
        "/mcp",
        any(move |req: AxumRequest| {
            let service = mcp_service.clone();
            let expected = expected.clone();
            async move {
                let authorized = match expected.as_ref() {
                    ExpectedAuth::Bearer(tok) => {
                        req.headers().get("authorization").and_then(|v| v.to_str().ok())
                            == Some(format!("Bearer {tok}").as_str())
                    }
                    ExpectedAuth::Header { name, value } => {
                        req.headers().get(name.as_str()).and_then(|v| v.to_str().ok()) == Some(value.as_str())
                    }
                    ExpectedAuth::QueryParam { key, value } => req
                        .uri()
                        .query()
                        .map(|q| {
                            url::form_urlencoded::parse(q.as_bytes())
                                .any(|(k, v)| k == key.as_str() && v == value.as_str())
                        })
                        .unwrap_or(false),
                };

                if !authorized {
                    return (StatusCode::UNAUTHORIZED, "unauthorized").into_response();
                }

                service.handle(req).await.into_response()
            }
        }),
    );

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    (format!("http://{addr}/mcp"), handle)
}

fn app_allow_private() -> Application {
    app::testing::configure()
        .with_env("ALLOW_PRIVATE_UPSTREAM_URLS", "true")
        .create()
}

fn app_public_https() -> Application {
    app::testing::configure()
        .with_env("APP_URL", "https://mcp.example.com")
        .create()
}

#[laravel::test(app = app_allow_private)]
async fn syncs_upstream_tools_injects_auth_and_executes_preserving_raw_json(app: Application) -> laravel::Result<()> {
    let (endpoint, handle) = spawn_mock_upstream(ExpectedAuth::Header {
        name: "x-api-key".to_owned(),
        value: "Token my-secret-header-val".to_owned(),
    })
    .await;

    let user = User::factory().create().await?;
    let cred = create!(Credential {
        user_id: user.id,
        name: "Mock Key",
        slug: "mock-key",
        kind: "static_secret",
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("my-secret-header-val"),
    })
    .await?;

    let server = create!(McpServer {
        user_id: user.id,
        name: "Mock Upstream",
        slug: "mock",
        endpoint_url: &endpoint,
        auth_mode: AUTH_MODE_CUSTOM_HEADER,
        credential_id: Some(cred.id),
        auth_injection_config: (AuthInjectionConfig {
            header_name: Some("X-API-Key".to_owned()),
            scheme: Some("Token".to_owned()),
            ..Default::default()
        }),
    })
    .await?;

    app.post(format!("/mcp-servers/{}/sync", server.id))
        .acting_as(&user)
        .await
        .assert_redirect();

    let reloaded = McpServer::find_or_fail(server.id).await?;
    assert_eq!(reloaded.sync_status, SYNC_STATUS_OK);
    assert!(reloaded.detected_protocol_version.is_some());
    assert!(reloaded.last_sync_error.is_none());

    let tools = McpTool::query()
        .filter(McpTool::mcp_server_id.eq(server.id))
        .get()
        .await?;
    assert_eq!(tools.len(), 2);
    for t in &tools {
        assert!(t.exposed_name.len() <= 40, "exposed_name too long: {}", t.exposed_name);
    }

    let echo_tool = tools
        .iter()
        .find(|t| t.upstream_name == "echo-exact")
        .expect("echo tool synced");
    assert_eq!(echo_tool.exposed_name, "mock__echo_exact");

    // Toggle tool off and back on.
    app.patch(format!("/mcp-tools/{}", echo_tool.id))
        .acting_as(&user)
        .form([("is_enabled", "0")])
        .await
        .assert_redirect();
    assert!(!McpTool::find_or_fail(echo_tool.id).await?.is_enabled);

    // Execute via interactive Tool Tester with empty string and padded whitespace
    // (must NOT be altered by global TrimStrings / ConvertEmptyStringsToNull!).
    let exec_resp = app
        .post("/tool-executions")
        .acting_as(&user)
        .json(json!({
            "target_kind": "mcp_tool",
            "target_id": echo_tool.id,
            "arguments_json": r#"{"message":"  keep spaces  ","prefix":""}"#,
        }))
        .await;

    exec_resp.assert_ok();
    let body: serde_json::Value = exec_resp.json();
    assert_eq!(body["is_error"], json!(false));
    let returned_text = body["content"][0]["text"].as_str().expect("text block");
    let echoed: serde_json::Value = serde_json::from_str(returned_text).expect("json echo");
    assert_eq!(echoed["message"], json!("  keep spaces  "));
    assert_eq!(echoed["prefix"], json!(""));

    // Cross-tenant tool execution returns 404.
    let bob = User::factory().create().await?;
    app.post("/tool-executions")
        .acting_as(&bob)
        .json(json!({
            "target_kind": "mcp_tool",
            "target_id": echo_tool.id,
            "arguments_json": r#"{"message":"hi"}"#,
        }))
        .await
        .assert_not_found();

    handle.abort();
    Ok(())
}

#[laravel::test(app = app_allow_private)]
async fn query_param_secret_does_not_leak_on_upstream_auth_failure(_app: Application) -> laravel::Result<()> {
    let (endpoint, handle) = spawn_mock_upstream(ExpectedAuth::QueryParam {
        key: "api_key".to_owned(),
        value: "expected-right-key".to_owned(),
    })
    .await;

    let user = User::factory().create().await?;
    let cred = create!(Credential {
        user_id: user.id,
        name: "Wrong Key",
        slug: "wrong-key",
        kind: "static_secret",
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("super-secret-wrong-key-xyz"),
    })
    .await?;

    let server = create!(McpServer {
        user_id: user.id,
        name: "Query Auth Server",
        slug: "qauth",
        endpoint_url: &endpoint,
        auth_mode: AUTH_MODE_QUERY_PARAM,
        credential_id: Some(cred.id),
        auth_injection_config: (AuthInjectionConfig {
            query_param: Some("api_key".to_owned()),
            ..Default::default()
        }),
    })
    .await?;

    SyncMcpToolsJob {
        mcp_server_id: server.id,
    }
    .handle()
    .await?;

    let reloaded = McpServer::find_or_fail(server.id).await?;
    assert_eq!(reloaded.sync_status, SYNC_STATUS_AUTH_REQUIRED);
    let err_msg = reloaded.last_sync_error.unwrap_or_default();
    assert!(
        !err_msg.contains("super-secret-wrong-key-xyz"),
        "query param secret leaked into last_sync_error: {err_msg}"
    );

    handle.abort();
    Ok(())
}

#[laravel::test(app = app_allow_private)]
async fn bearer_token_sync_works_end_to_end(_app: Application) -> laravel::Result<()> {
    let (endpoint, handle) = spawn_mock_upstream(ExpectedAuth::Bearer("my-bearer-99".to_owned())).await;

    let user = User::factory().create().await?;
    let cred = create!(Credential {
        user_id: user.id,
        name: "Bearer Key",
        slug: "bearer-key",
        kind: "static_secret",
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("my-bearer-99"),
    })
    .await?;

    let server = create!(McpServer {
        user_id: user.id,
        name: "Bearer Server",
        slug: "bearer_srv",
        endpoint_url: &endpoint,
        auth_mode: AUTH_MODE_BEARER_TOKEN,
        credential_id: Some(cred.id),
        auth_injection_config: AuthInjectionConfig::default(),
    })
    .await?;

    SyncMcpToolsJob {
        mcp_server_id: server.id,
    }
    .handle()
    .await?;

    let reloaded = McpServer::find_or_fail(server.id).await?;
    assert_eq!(reloaded.sync_status, SYNC_STATUS_OK);

    handle.abort();
    Ok(())
}

#[laravel::test]
async fn client_metadata_doc_is_404_on_local_app_url(app: Application) -> laravel::Result<()> {
    app.get("/.well-known/mcp-client-metadata.json")
        .await
        .assert_not_found();
    Ok(())
}

#[laravel::test(app = app_public_https)]
async fn client_metadata_doc_is_served_on_public_https_app_url(app: Application) -> laravel::Result<()> {
    let resp = app.get("/.well-known/mcp-client-metadata.json").await;
    resp.assert_ok();
    let doc: serde_json::Value = resp.json();
    assert_eq!(
        doc["client_id"],
        json!("https://mcp.example.com/.well-known/mcp-client-metadata.json")
    );
    assert_eq!(doc["application_type"], json!("web"));
    assert_eq!(
        doc["redirect_uris"],
        json!(["https://mcp.example.com/mcp-servers/oauth/callback"])
    );
    Ok(())
}

#[laravel::test]
async fn server_update_preserves_extra_headers_clears_scheme_and_resets_oauth_on_endpoint_change(
    app: Application,
) -> laravel::Result<()> {
    use app::models::{
        AUTH_MODE_OAUTH2, CREDENTIAL_KIND_OAUTH2, OAUTH_STATUS_CONNECTED, OAUTH_STATUS_DISCONNECTED, OAuthServerConfig,
    };
    use std::collections::BTreeMap;

    let user = User::factory().create().await?;
    let cred = create!(Credential {
        user_id: user.id,
        name: "API Key",
        slug: "api-key",
        kind: "static_secret",
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::static_secret("secret-val"),
    })
    .await?;

    let mut headers = BTreeMap::new();
    headers.insert("X-Tenant".to_owned(), "acme".to_owned());

    let server = create!(McpServer {
        user_id: user.id,
        name: "Custom Header MCP",
        slug: "ch_mcp",
        endpoint_url: "https://mcp.example.com/mcp",
        auth_mode: AUTH_MODE_CUSTOM_HEADER,
        credential_id: Some(cred.id),
        auth_injection_config: (AuthInjectionConfig {
            header_name: Some("X-API-Key".to_owned()),
            scheme: Some("Token".to_owned()),
            extra_headers: headers,
            ..Default::default()
        }),
    })
    .await?;

    // Renaming without submitting extra_headers_json must preserve extra_headers (M1),
    // while submitting an empty scheme must clear scheme (M2).
    app.patch(format!("/mcp-servers/{}", server.id))
        .acting_as(&user)
        .form([
            ("name", "Renamed MCP"),
            ("auth_mode", AUTH_MODE_CUSTOM_HEADER),
            ("credential_id", &cred.id.to_string()),
            ("header_name", "X-API-Key"),
            ("scheme", ""),
        ])
        .await
        .assert_redirect();

    let updated = McpServer::find_or_fail(server.id).await?;
    assert_eq!(updated.name, "Renamed MCP");
    assert_eq!(updated.auth_injection_config.scheme, None);
    assert_eq!(
        updated
            .auth_injection_config
            .extra_headers
            .get("X-Tenant")
            .map(String::as_str),
        Some("acme")
    );

    // Changing endpoint_url on an OAuth server must clear oauth_config, oauth_client_secret,
    // and disconnect the attached OAuth credential (M3).
    let oauth_cred = create!(Credential {
        user_id: user.id,
        name: "OAuth Cred",
        slug: "oauth-cred",
        kind: CREDENTIAL_KIND_OAUTH2,
        allowed_hosts: HostAllowlist::default(),
        secret_payload: CredentialPayload::oauth2_empty(),
        oauth_status: Some(OAUTH_STATUS_CONNECTED),
    })
    .await?;

    let oauth_srv = create!(McpServer {
        user_id: user.id,
        name: "OAuth MCP",
        slug: "oauth_mcp",
        endpoint_url: "https://server-a.example.com/mcp",
        auth_mode: AUTH_MODE_OAUTH2,
        credential_id: Some(oauth_cred.id),
        auth_injection_config: AuthInjectionConfig::default(),
        oauth_config: Some(OAuthServerConfig {
            client_id: Some("client-a".to_owned()),
            ..Default::default()
        }),
        oauth_client_secret: Some("secret-a"),
    })
    .await?;

    app.patch(format!("/mcp-servers/{}", oauth_srv.id))
        .acting_as(&user)
        .form([
            ("endpoint_url", "https://server-b.example.com/mcp"),
            ("auth_mode", AUTH_MODE_OAUTH2),
        ])
        .await
        .assert_redirect();

    let reloaded_srv = McpServer::find_or_fail(oauth_srv.id).await?;
    assert!(reloaded_srv.oauth_config.is_none());
    assert!(reloaded_srv.oauth_client_secret.is_none());
    assert_eq!(reloaded_srv.sync_status, SYNC_STATUS_AUTH_REQUIRED);

    let reloaded_cred = Credential::find_or_fail(oauth_cred.id).await?;
    assert_eq!(reloaded_cred.oauth_status.as_deref(), Some(OAUTH_STATUS_DISCONNECTED));

    // Cross-tenant credential attachment must be rejected (422) and server/tool mutations 404.
    let bob = User::factory().create().await?;
    app.post("/mcp-servers")
        .acting_as(&bob)
        .form([
            ("name", "Bob Steal"),
            ("slug", "bob_steal"),
            ("endpoint_url", "https://mcp.example.com/mcp"),
            ("auth_mode", AUTH_MODE_BEARER_TOKEN),
            ("credential_id", &cred.id.to_string()),
        ])
        .await
        .assert_invalid(&["credential_id"]);

    app.post(format!("/mcp-servers/{}/sync", server.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    app.post(format!("/mcp-servers/{}/oauth/redirect", oauth_srv.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    Ok(())
}
