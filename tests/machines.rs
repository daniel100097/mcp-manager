use app::models::{Machine, User};
use laravel::testing::prelude::*;

#[laravel::test]
async fn users_can_manage_their_machines_and_pause_gateway(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;

    app.post("/machines")
        .acting_as(&user)
        .form([("name", "MacBook Pro"), ("description", "Primary laptop")])
        .await
        .assert_redirect();

    let machine = Machine::first_where(Machine::user_id.eq(user.id))
        .await?
        .expect("machine created");

    assert_eq!(machine.slug, "macbook-pro");
    assert!(machine.is_enabled);

    app.patch(format!("/machines/{}", machine.id))
        .acting_as(&user)
        .json(json!({ "is_enabled": false, "allow_project_auto_discovery": false }))
        .await
        .assert_redirect();

    let updated = Machine::find_or_fail(machine.id).await?;
    assert!(!updated.is_enabled);
    assert!(!updated.allow_project_auto_discovery);

    app.post("/gateway/pause").acting_as(&user).await.assert_redirect();
    assert!(User::find_or_fail(user.id).await?.gateway_paused);

    app.delete("/gateway/pause").acting_as(&user).await.assert_redirect();
    assert!(!User::find_or_fail(user.id).await?.gateway_paused);

    app.delete(format!("/machines/{}", machine.id))
        .acting_as(&user)
        .await
        .assert_redirect_to("/machines");

    app.assert_model_missing(&machine).await;

    Ok(())
}

#[laravel::test]
async fn users_cannot_access_another_users_machine(app: Application) -> laravel::Result<()> {
    let owner = User::factory().create().await?;
    let other = User::factory().create().await?;
    let machine = Machine::factory().for_(Machine::user, &owner).create().await?;

    app.get(format!("/machines/{}", machine.id))
        .acting_as(&other)
        .await
        .assert_not_found();

    app.patch(format!("/machines/{}", machine.id))
        .acting_as(&other)
        .json(json!({ "name": "Hijacked" }))
        .await
        .assert_not_found();

    app.delete(format!("/machines/{}", machine.id))
        .acting_as(&other)
        .await
        .assert_not_found();

    Ok(())
}
