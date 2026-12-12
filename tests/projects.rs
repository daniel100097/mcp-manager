use app::models::{Machine, MachineToken, Project, User};
use laravel::testing::prelude::*;

#[laravel::test]
async fn users_can_create_update_and_delete_projects(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &user).create().await?;

    app.post("/projects")
        .acting_as(&user)
        .form([("name", "Acme API"), ("project_key", "Acme-API")])
        .await
        .assert_redirect();

    let project = Project::first_where(Project::user_id.eq(user.id))
        .await?
        .expect("project created");

    assert_eq!(project.project_key, "acme-api");
    assert!(!project.auto_discovered);

    // Bind a token to this project, then verify deleting the project cleanly unbinds it.
    app.post(format!("/machines/{}/tokens", machine.id))
        .acting_as(&user)
        .form([("name", "CI"), ("bound_project_id", &project.id.to_string())])
        .await
        .assert_redirect();

    app.get(format!("/machines/{}/connect?project=acme-api", machine.id))
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_inertia()
        .component("Machines/Connect");

    app.delete(format!("/projects/{}", project.id))
        .acting_as(&user)
        .await
        .assert_redirect_to("/projects");

    app.assert_model_missing(&project).await;

    let token = MachineToken::first_where(MachineToken::machine_id.eq(machine.id))
        .await?
        .expect("token still exists");
    assert!(token.bound_project_id.is_none());
    assert!(
        token.revoked_at.is_some(),
        "tokens locked to a deleted project must be revoked"
    );

    Ok(())
}

#[laravel::test]
async fn users_cannot_access_another_users_project(app: Application) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let other = User::factory().create().await?;
    let project = Project::factory().for_(Project::user, &owner).create().await?;

    app.get(format!("/projects/{}", project.id))
        .acting_as(&other)
        .await
        .assert_not_found();

    app.delete(format!("/projects/{}", project.id))
        .acting_as(&other)
        .await
        .assert_not_found();

    Ok(())
}
