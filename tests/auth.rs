use app::models::{User, UserIdentity};
use laravel::auth::VerificationEmail;
use laravel::auth::social::{self, Provider};
use laravel::mail;
use laravel::model::create;
use laravel::testing::prelude::*;

#[laravel::test]
async fn users_can_register_and_log_in(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();

    let register = app
        .post("/register")
        .form([
            ("name", "Alice Example"),
            ("email", "Alice@Example.com"),
            ("password", "super-secure-pass-123"),
            ("password_confirmation", "super-secure-pass-123"),
        ])
        .await;

    register.assert_redirect_to("/");

    app.assert_database_has(
        "users",
        json!({ "email": "alice@example.com", "name": "Alice Example" }),
    )
    .await;

    mail.assert_queued::<VerificationEmail>();

    app.post("/logout")
        .with_cookies_from(&register)
        .await
        .assert_redirect_to("/login");

    let login = app
        .post("/login")
        .form([("email", "alice@example.com"), ("password", "super-secure-pass-123")])
        .await;

    login.assert_redirect_to("/");

    Ok(())
}

#[laravel::test]
async fn registration_can_be_disabled(_app: Application) -> laravel::Result<()> {
    let app = app::testing::configure()
        .with_env("ALLOW_REGISTRATION", "false")
        .create();

    app.get("/register").await.assert_forbidden();

    app.post("/register")
        .form([
            ("name", "Blocked"),
            ("email", "blocked@example.com"),
            ("password", "super-secure-pass-123"),
            ("password_confirmation", "super-secure-pass-123"),
        ])
        .await
        .assert_forbidden();

    let _social = social::fake().with(
        Provider::GOOGLE,
        social::User::fake("google-blocked")
            .name("Blocked SSO")
            .verified_email("sso-blocked@example.com"),
    );

    app.get("/auth/google/callback").await.assert_redirect_to("/login");

    app.assert_database_missing("users", json!({ "email": "sso-blocked@example.com" }))
        .await;

    Ok(())
}

#[laravel::test]
async fn registration_respects_allowed_domains_for_password_and_sso(_app: Application) -> laravel::Result<()> {
    let app = app::testing::configure()
        .with_env("ALLOWED_REGISTRATION_DOMAINS", "acme.dev")
        .create();

    app.post("/register")
        .form([
            ("name", "Outsider"),
            ("email", "outsider@other.com"),
            ("password", "super-secure-pass-123"),
            ("password_confirmation", "super-secure-pass-123"),
        ])
        .await
        .assert_invalid(&["email"]);

    let _social = social::fake().with(
        Provider::GITHUB,
        social::User::fake("gh-outsider")
            .name("Outsider")
            .verified_email("outsider@other.com"),
    );

    app.get("/auth/github/callback").await.assert_redirect_to("/login");

    app.assert_database_missing("users", json!({ "email": "outsider@other.com" }))
        .await;

    Ok(())
}

#[laravel::test]
async fn sso_signup_and_unverified_password_clearing(app: Application) -> laravel::Result<()> {
    let unverified = User::factory()
        .unverified()
        .state(|u, _| u.email("victim@example.com").password("attacker-password"))
        .create()
        .await?;

    let _social = social::fake().with(
        Provider::GOOGLE,
        social::User::fake("google-victim")
            .name("Real Victim")
            .verified_email("victim@example.com"),
    );

    app.get("/auth/google/callback").await.assert_redirect_to("/");

    let reloaded = User::find_or_fail(unverified.id).await?;
    assert!(reloaded.email_verified_at.is_some());
    assert!(
        reloaded.password.is_none(),
        "unverified local password must be cleared when SSO links"
    );

    app.assert_database_has(
        "user_identities",
        json!({
            "user_id": unverified.id,
            "provider": "google",
            "provider_subject": "google-victim",
        }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn cannot_unlink_last_login_method_without_password(app: Application) -> laravel::Result<()> {
    let user = User::factory().without_password().create().await?;
    let identity = create!(UserIdentity {
        user_id: user.id,
        provider: "google",
        provider_subject: "google-only-1",
        provider_email: Some(&user.email),
    })
    .await?;

    app.delete(format!("/settings/identities/{}", identity.id))
        .acting_as(&user)
        .await
        .assert_redirect();

    app.assert_model_exists(&identity).await;

    Ok(())
}
