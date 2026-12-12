use laravel::auth::social;
use laravel::db;
use laravel::hash::PasswordHash;
use laravel::model::create;

use crate::config::services::PlatformConfig;
use crate::models::{User, UserIdentity};
use crate::social::storage_provider_key;

pub enum SocialAuthOutcome {
    Authenticated(Box<User>),
    EmailUnverified,
    AccountUnverified,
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

    if let Some(user) = User::first_where(User::email.eq(&email)).await? {
        return link_existing_user_by_verified_email(user, &provider_key, &profile.id, &email).await;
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
        .unwrap_or(&email)
        .to_owned();

    let created = db::transaction(async |_tx| {
        let user = create!(User {
            name: &display_name,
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

        Ok(user)
    })
    .await;

    match created {
        Ok(user) => Ok(SocialAuthOutcome::Authenticated(Box::new(user))),
        Err(err) if db::is_unique_violation(&err) => {
            if let Some(identity) = UserIdentity::first_where(
                UserIdentity::provider.eq(&provider_key) & UserIdentity::provider_subject.eq(&profile.id),
            )
            .await?
                && let Some(user) = User::find(identity.user_id).await?
            {
                return Ok(SocialAuthOutcome::Authenticated(Box::new(user)));
            }
            if let Some(user) = User::first_where(User::email.eq(&email)).await? {
                return link_existing_user_by_verified_email(user, &provider_key, &profile.id, &email).await;
            }
            Err(err)
        }
        Err(err) => Err(err),
    }
}

async fn link_existing_user_by_verified_email(
    user: User,
    provider_key: &str,
    provider_subject: &str,
    email: &str,
) -> laravel::Result<SocialAuthOutcome> {
    // Refuse to auto-link unverified local accounts so a pre-seeded account can never be
    // handed to a victim or hijacked via SSO email matching.
    if user.email_verified_at.is_none() {
        return Ok(SocialAuthOutcome::AccountUnverified);
    }

    let user_id = user.id;
    db::transaction(async |_tx| {
        let already_linked = UserIdentity::query()
            .filter(UserIdentity::provider.eq(provider_key) & UserIdentity::provider_subject.eq(provider_subject))
            .exists()
            .await?;

        if !already_linked {
            create!(UserIdentity {
                user_id,
                provider: provider_key,
                provider_subject,
                provider_email: Some(email),
            })
            .await?;
        }

        Ok(())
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
