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

fn app_registration_disabled() -> Application {
    app::testing::configure()
        .with_env("ALLOW_REGISTRATION", "false")
        .create()
}

fn app_allowed_domains() -> Application {
    app::testing::configure()
        .with_env("ALLOWED_REGISTRATION_DOMAINS", "acme.dev")
        .create()
}

fn app_with_oidc() -> Application {
    app::testing::configure()
        .with_envs([
            ("OIDC_ISSUER_URL", "https://IdP.Example.COM/realms/main/"),
            ("OIDC_AUTHORIZE_URL", "https://idp.example.com/auth"),
            ("OIDC_TOKEN_URL", "https://idp.example.com/token"),
            ("OIDC_USERINFO_URL", "https://idp.example.com/userinfo"),
            ("OIDC_CLIENT_ID", "test-client"),
            ("OIDC_CLIENT_SECRET", "test-secret"),
        ])
        .create()
}

#[laravel::test(app = app_registration_disabled)]
async fn registration_can_be_disabled(app: Application) -> laravel::Result<()> {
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

#[laravel::test(app = app_allowed_domains)]
async fn registration_respects_allowed_domains_for_password_and_sso(app: Application) -> laravel::Result<()> {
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

#[laravel::test]
async fn unverified_users_are_redirected_to_verify_email(app: Application) -> laravel::Result<()> {
    let unverified = User::factory().unverified().create().await?;

    app.get("/")
        .acting_as(&unverified)
        .await
        .assert_redirect_to("/verify-email");

    app.get("/machines")
        .acting_as(&unverified)
        .await
        .assert_redirect_to("/verify-email");

    Ok(())
}

#[laravel::test]
async fn sso_claim_of_unverified_account_wipes_planted_identities_and_tokens(app: Application) -> laravel::Result<()> {
    use app::models::{Machine, MachineToken, generate_machine_token};

    let attacker_pre_reg = User::factory()
        .unverified()
        .state(|u, _| u.email("victim-c1@example.com").password("attacker-pass"))
        .create()
        .await?;

    let planted_identity = create!(UserIdentity {
        user_id: attacker_pre_reg.id,
        provider: "github",
        provider_subject: "attacker-gh-sub",
        provider_email: Some("attacker@evil.test"),
    })
    .await?;

    let machine = Machine::factory()
        .for_(Machine::user, &attacker_pre_reg)
        .create()
        .await?;
    let generated = generate_machine_token();
    let planted_token = create!(MachineToken {
        user_id: attacker_pre_reg.id,
        machine_id: machine.id,
        name: "Planted token",
        token_prefix: generated.prefix,
        token_hash: generated.hash,
    })
    .await?;

    let _social = social::fake().with(
        Provider::GOOGLE,
        social::User::fake("victim-google-sub")
            .name("Real Owner")
            .verified_email("victim-c1@example.com"),
    );

    app.get("/auth/google/callback").await.assert_redirect_to("/");

    let reloaded_user = User::find_or_fail(attacker_pre_reg.id).await?;
    assert!(reloaded_user.password.is_none());
    assert!(reloaded_user.email_verified_at.is_some());

    app.assert_model_missing(&planted_identity).await;

    let reloaded_token = MachineToken::find_or_fail(planted_token.id).await?;
    assert!(reloaded_token.revoked_at.is_some());

    app.assert_database_has(
        "user_identities",
        json!({
            "user_id": attacker_pre_reg.id,
            "provider": "google",
            "provider_subject": "victim-google-sub",
        }),
    )
    .await;

    Ok(())
}

#[laravel::test]
async fn changing_email_requires_current_password_and_sends_verification(app: Application) -> laravel::Result<()> {
    let mail = mail::fake();
    let user = User::factory().create().await?;

    app.patch("/settings/profile")
        .acting_as(&user)
        .form([("name", "Updated Name"), ("email", "new-email@example.com")])
        .await
        .assert_invalid(&["current_password"]);

    app.patch("/settings/profile")
        .acting_as(&user)
        .form([
            ("name", "Updated Name"),
            ("email", "new-email@example.com"),
            ("current_password", "password"),
        ])
        .await
        .assert_redirect();

    let updated = User::find_or_fail(user.id).await?;
    assert_eq!(updated.email, "new-email@example.com");
    assert!(updated.email_verified_at.is_none());
    mail.assert_queued::<VerificationEmail>();

    Ok(())
}

#[laravel::test(app = app_with_oidc)]
async fn oidc_identities_are_namespaced_by_normalized_issuer(app: Application) -> laravel::Result<()> {
    let _social = social::fake().with(
        "oidc",
        social::User::fake("sub-42")
            .name("Corp User")
            .verified_email("corp@example.com"),
    );

    app.get("/auth/oidc/callback").await.assert_redirect_to("/");

    app.assert_database_has(
        "user_identities",
        json!({
            "provider": "oidc:https://idp.example.com/realms/main",
            "provider_subject": "sub-42",
        }),
    )
    .await;

    Ok(())
}
