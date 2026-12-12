use app::models::{Machine, MachineToken, Project, User};
use laravel::testing::prelude::*;

#[laravel::test]
async fn users_can_issue_and_revoke_machine_tokens(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;
    let project = Project::factory().for_(Project::user, &user).create().await?;

    app.post(format!("/machines/{}/tokens", machine.id))
        .acting_as(&user)
        .form([
            ("name", "Claude Code"),
            ("bound_agent_slug", "Claude Code"),
            ("bound_project_id", &project.id.to_string()),
        ])
        .await
        .assert_redirect();

    let token = MachineToken::first_where(MachineToken::machine_id.eq(machine.id))
        .await?
        .expect("token created");

    assert_eq!(token.bound_agent_slug.as_deref(), Some("claude-code"));
    assert_eq!(token.bound_project_id, Some(project.id));
    assert!(token.token_prefix.starts_with("mcpm_mt_"));
    assert!(token.revoked_at.is_none());

    app.delete(format!("/machine-tokens/{}", token.id))
        .acting_as(&user)
        .await
        .assert_redirect();

    let revoked = MachineToken::find_or_fail(token.id).await?;
    assert!(revoked.revoked_at.is_some());

    Ok(())
}

#[laravel::test]
async fn users_cannot_bind_another_users_project_to_a_token(app: Application) -> laravel::Result<()> {
    let alice = User::factory().create().await?;
    let bob = User::factory().create().await?;
    let alice_machine = Machine::factory().for_(Machine::user, &alice).create().await?;
    let bob_project = Project::factory().for_(Project::user, &bob).create().await?;

    app.post(format!("/machines/{}/tokens", alice_machine.id))
        .acting_as(&alice)
        .form([("name", "Attempt"), ("bound_project_id", &bob_project.id.to_string())])
        .await
        .assert_invalid(&["bound_project_id"]);

    app.assert_database_count("machine_tokens", 0).await;

    Ok(())
}

#[laravel::test]
async fn invalid_agent_lock_fails_validation(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;

    app.post(format!("/machines/{}/tokens", machine.id))
        .acting_as(&user)
        .form([("name", "Bad Agent"), ("bound_agent_slug", "!!!")])
        .await
        .assert_invalid(&["bound_agent_slug"]);

    app.assert_database_count("machine_tokens", 0).await;

    Ok(())
}

#[laravel::test]
async fn cross_tenant_token_and_connect_routes_return_404_and_db_enforces_composite_fk(
    app: Application,
) -> laravel::Result<()> {
    use app::models::generate_machine_token;
    use laravel::db;
    use laravel::model::create;

    let alice = User::factory().create().await?;
    let bob = User::factory().create().await?;
    let alice_machine = Machine::factory().for_(Machine::user, &alice).create().await?;
    let generated = generate_machine_token();
    let alice_token = create!(MachineToken {
        user_id: alice.id,
        machine_id: alice_machine.id,
        name: "Alice Token",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;

    app.post(format!("/machines/{}/tokens", alice_machine.id))
        .acting_as(&bob)
        .form([("name", "Hijack")])
        .await
        .assert_not_found();

    app.delete(format!("/machine-tokens/{}", alice_token.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    app.get(format!("/machines/{}/connect", alice_machine.id))
        .acting_as(&bob)
        .await
        .assert_not_found();

    // Prove SQLite foreign_keys=on + composite FK blocks cross-tenant rows even at DB layer.
    let bad = generate_machine_token();
    let err = create!(MachineToken {
        user_id: bob.id,
        machine_id: alice_machine.id,
        name: "DB Cross Tenant",
        token_prefix: bad.prefix,
        token_hash: bad.hash,
    })
    .await
    .expect_err("composite FK must reject mismatched user_id/machine_id");

    assert!(db::is_foreign_key_violation(&err));

    Ok(())
}

#[laravel::test]
async fn owners_see_their_usable_tokens_in_full(app: Application) -> laravel::Result<()> {
    use app::models::{generate_machine_token, hash_token};
    use laravel::model::create;
    use serde_json::Value;

    let alice = User::factory().create().await?;
    let bob = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &alice).create().await?;

    app.get("/machine-token-secrets").await.assert_redirect();

    for name in ["Codex CLI", "Claude Code"] {
        app.post(format!("/machines/{}/tokens", machine.id))
            .acting_as(&alice)
            .form([("name", name)])
            .await
            .assert_redirect();
    }
    let tokens = MachineToken::query()
        .filter(MachineToken::machine_id.eq(machine.id))
        .order_by(MachineToken::id.asc())
        .get()
        .await?;
    let (kept, revoked) = (&tokens[0], &tokens[1]);

    // A token from before secrets were stored only exists as a hash, so there is nothing to show for it.
    let generated = generate_machine_token();
    let hash_only = create!(MachineToken {
        user_id: alice.id,
        machine_id: machine.id,
        name: "Issued before secrets were stored",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;

    app.delete(format!("/machine-tokens/{}", revoked.id))
        .acting_as(&alice)
        .await
        .assert_redirect();
    assert!(MachineToken::find_or_fail(revoked.id).await?.secret.is_none());

    let shown: Value = app
        .get("/machine-token-secrets")
        .acting_as(&alice)
        .await
        .assert_ok()
        .assert_header_contains("cache-control", "no-store")
        .assert_json_count_at("secrets", 1)
        .assert_json_missing_path(&format!("secrets.{}", revoked.id))
        .assert_json_missing_path(&format!("secrets.{}", hash_only.id))
        .json();
    let secret = shown["secrets"][kept.id.to_string()]
        .as_str()
        .expect("token shown in full");
    assert_eq!(hash_token(secret), kept.token_hash);

    app.get("/machine-token-secrets")
        .acting_as(&bob)
        .await
        .assert_ok()
        .assert_json_count_at("secrets", 0);

    Ok(())
}
