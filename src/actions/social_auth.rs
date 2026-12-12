use laravel::auth::social;
use laravel::hash::PasswordHash;
use laravel::model::{create, update};

use crate::config::services::PlatformConfig;
use crate::models::{User, UserIdentity};
use crate::social::storage_provider_key;

pub enum SocialAuthOutcome {
    Authenticated(Box<User>),
    EmailUnverified,
    RegistrationDisabled,
    DomainNotAllowed,
}

pub async fn resolve_or_register_social_user(profile: &social::User) -> laravel::Result<SocialAuthOutcome> {
    let provider_key = storage_provider_key(&profile.provider);

    if let Some(identity) = UserIdentity::first_where(
        UserIdentity::provider.eq(&provider_key) & UserIdentity::provider_subject.eq(&profile.id),
    )
    .await?
        && let Some(user) = User::find(identity.user_id).await?
    {
        return Ok(SocialAuthOutcome::Authenticated(Box::new(user)));
    }

    let Some(email) = profile.verified_email() else {
        return Ok(SocialAuthOutcome::EmailUnverified);
    };

    let email = email.trim().to_ascii_lowercase();

    if let Some(mut user) = User::first_where(User::email.eq(&email)).await? {
        // Clear any unverified local password so a pre-registered attacker cannot log in.
        if user.email_verified_at.is_none() {
            update!(user {
                password: None::<PasswordHash>,
                email_verified_at: Some(laravel::now()),
            })
            .await?;
        }

        create!(UserIdentity {
            user_id: user.id,
            provider: &provider_key,
            provider_subject: &profile.id,
            provider_email: Some(&email),
        })
        .await?;

        return Ok(SocialAuthOutcome::Authenticated(Box::new(user)));
    }

    let config = laravel::config();
    let platform = config.section::<PlatformConfig>();
    if !platform.allow_registration {
        return Ok(SocialAuthOutcome::RegistrationDisabled);
    }
    if !platform.is_registration_allowed_for(&email) {
        return Ok(SocialAuthOutcome::DomainNotAllowed);
    }

    let display_name = profile
        .name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(&email);

    let user = create!(User {
        name: display_name,
        email: &email,
        email_verified_at: Some(laravel::now()),
        password: None::<PasswordHash>,
    })
    .await?;

    create!(UserIdentity {
        user_id: user.id,
        provider: &provider_key,
        provider_subject: &profile.id,
        provider_email: Some(&email),
    })
    .await?;

    Ok(SocialAuthOutcome::Authenticated(Box::new(user)))
}

pub async fn link_social_identity(user: &User, profile: &social::User) -> laravel::Result<Result<(), &'static str>> {
    let provider_key = storage_provider_key(&profile.provider);

    if let Some(existing) = UserIdentity::first_where(
        UserIdentity::provider.eq(&provider_key) & UserIdentity::provider_subject.eq(&profile.id),
    )
    .await?
    {
        if existing.user_id == user.id {
            return Ok(Ok(()));
        }

        return Ok(Err("That SSO account is already linked to a different user."));
    }

    let email = profile.verified_email().map(|value| value.trim().to_ascii_lowercase());

    create!(UserIdentity {
        user_id: user.id,
        provider: &provider_key,
        provider_subject: &profile.id,
        provider_email: email,
    })
    .await?;

    Ok(Ok(()))
}
