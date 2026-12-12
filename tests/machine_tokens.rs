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
