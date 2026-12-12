use app::models::User;
use laravel::testing::prelude::*;

#[laravel::test]
async fn guests_are_redirected_to_login(app: Application) {
    app.get("/").await.assert_redirect_to("/login");
}

#[laravel::test]
async fn authenticated_users_see_the_dashboard(app: Application) -> laravel::Result<()> {
    let user = User::factory().create().await?;

    app.get("/")
        .acting_as(&user)
        .await
        .assert_ok()
        .assert_inertia()
        .component("Dashboard");

    Ok(())
}
