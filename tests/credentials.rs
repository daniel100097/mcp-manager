use app::models::{AUTH_MODE_BEARER_TOKEN, AUTH_MODE_OAUTH2, CREDENTIAL_KIND_OAUTH2, Credential, McpServer, User};
use laravel::testing::prelude::*;

#[laravel::test]
async fn users_can_manage_credentials_and_secrets_never_leak_to_ui(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;

    app.post("/credentials")
        .acting_as(&user)
        .form([
            ("name", "YouTrack Token"),
            ("secret_value", "perm-super-secret-value-999"),
            ("allowed_hosts", "tickets.example.com, api.example.com:8443"),
        ])
        .await
        .assert_redirect();

    let page = app.get("/credentials").acting_as(&user).await;
    page.assert_ok();
    assert!(
        !page.text().contains("perm-super-secret-value-999"),
        "plaintext credential must never appear in Inertia response"
    );

    let cred = Credential::first_where(Credential::user_id.eq(user.id))
        .await?
        .expect("credential created");
    assert_eq!(
        cred.allowed_hosts.0,
        vec!["tickets.example.com", "api.example.com:8443"]
    );
    assert_eq!(
        cred.secret_payload.static_secret_value(),
        Some("perm-super-secret-value-999")
    );

    // Cross-tenant access must return 404.
    let bob = User::factory().create().await?;
    app.delete(format!("/credentials/{}", cred.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    // Update name and rotate secret.
    app.patch(format!("/credentials/{}", cred.id))
        .acting_as(&user)
        .form([
            ("name", "YouTrack Rotated"),
            ("secret_value", "perm-new-secret"),
            ("allowed_hosts", "tickets.example.com"),
        ])
        .await
        .assert_redirect();

    let updated = Credential::find_or_fail(cred.id).await?;
    assert_eq!(updated.name, "YouTrack Rotated");
    assert_eq!(updated.secret_payload.static_secret_value(), Some("perm-new-secret"));

    Ok(())
}

#[laravel::test]
async fn deleting_referenced_credential_is_refused_and_oauth_server_delete_cleans_up(
    app: Application,
) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let cred = Credential::factory().for_(Credential::user, &user).create().await?;

    let server = McpServer::factory()
        .for_(McpServer::user, &user)
        .state(move |s, _| {
            s.name("Linear MCP")
                .slug("linear")
                .auth_mode(AUTH_MODE_BEARER_TOKEN)
                .credential_id(Some(cred.id))
        })
        .create()
        .await?;

    // Deleting while referenced must fail with validation error.
    app.delete(format!("/credentials/{}", cred.id))
        .acting_as(&user)
        .await
        .assert_invalid(&["credential"]);

    app.assert_model_exists(&cred).await;

    // Delete server first, then credential can be deleted cleanly.
    app.delete(format!("/mcp-servers/{}", server.id))
        .acting_as(&user)
        .await
        .assert_redirect_to("/mcp-servers");

    app.delete(format!("/credentials/{}", cred.id))
        .acting_as(&user)
        .await
        .assert_redirect();

    app.assert_model_missing(&cred).await;

    // Creating an OAuth 2.1 MCP server auto-creates a 1:1 oauth2 credential, and deleting the server deletes it.
    app.post("/mcp-servers")
        .acting_as(&user)
        .form([
            ("name", "Notion"),
            ("slug", "notion"),
            ("endpoint_url", "https://mcp.notion.com/mcp"),
            ("auth_mode", AUTH_MODE_OAUTH2),
        ])
        .await
        .assert_redirect();

    let oauth_server = McpServer::first_where(McpServer::user_id.eq(user.id) & McpServer::slug.eq("notion"))
        .await?
        .expect("oauth server created");
    let oauth_cred_id = oauth_server.credential_id.expect("1:1 oauth credential created");
    let oauth_cred = Credential::find_or_fail(oauth_cred_id).await?;
    assert_eq!(oauth_cred.kind, CREDENTIAL_KIND_OAUTH2);

    app.delete(format!("/mcp-servers/{}", oauth_server.id))
        .acting_as(&user)
        .await
        .assert_redirect_to("/mcp-servers");

    app.assert_model_missing(&oauth_server).await;
    app.assert_model_missing(&oauth_cred).await;

    Ok(())
}
