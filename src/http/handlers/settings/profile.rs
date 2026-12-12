use laravel::auth::{Auth, EmailVerification};
use laravel::hash::{self, Password};
use laravel::inertia::{self, Page, props};
use laravel::model::update;
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

use crate::config::services::PlatformConfig;
use crate::models::{User, UserIdentity};
use crate::social;

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateProfileInput {
    #[validate(required, max_length(255))]
    pub name: String,
    #[transform(lowercase)]
    #[validate(required, email)]
    pub email: String,
    pub current_password: Option<Password>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdatePasswordInput {
    pub current_password: Option<Password>,
    #[validate(required, password, confirmed)]
    pub password: Password,
}

pub async fn show(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let identities = UserIdentity::query()
        .filter(UserIdentity::user_id.eq(user.id))
        .order_by(UserIdentity::created_at.asc())
        .order_by(UserIdentity::id.asc())
        .get()
        .await?;

    let sso_providers = social::configured_providers();

    Ok(inertia::render(
        "Settings/Profile",
        props! {
            "profile" => json!({
                "name": user.name,
                "email": user.email,
                "email_verified_at": user.email_verified_at,
                "has_password": user.has_password(),
            }),
            identities,
            sso_providers,
        },
    ))
}

pub async fn update(
    Authenticated(mut user): Authenticated<User>,
    verification: EmailVerification<User>,
    Valid(input): Valid<UpdateProfileInput>,
) -> laravel::Result<Redirect> {
    if input.email != user.email {
        if let Some(existing_hash) = &user.password {
            let Some(current) = &input.current_password else {
                invalid!(current_password => "Enter your current password to change your email address.");
            };

            if !hash::check(current, existing_hash).await {
                invalid!(current_password => "Your current password is incorrect.");
            }
        }

        let config = laravel::config();
        let platform = config.section::<PlatformConfig>();
        if !platform.is_email_domain_allowed(&input.email) {
            invalid!(email => "This email domain is not allowed.");
        }

        let taken = User::query()
            .filter(User::email.eq(&input.email) & User::id.ne(user.id))
            .exists()
            .await?;

        if taken {
            invalid!(email => "This email address is already taken.");
        }

        update!(user {
            name: &input.name,
            email: &input.email,
            email_verified_at: None::<laravel::time::Timestamp>,
        })
        .await?;

        verification.send_link(&user).await?;
        inertia::flash("toast", "Profile updated. Please verify your new email address.")?;
    } else {
        update!(user { name: &input.name }).await?;
        inertia::flash("toast", "Profile updated.")?;
    }

    Ok(Redirect::back())
}

pub async fn update_password(
    Authenticated(user): Authenticated<User>,
    auth: Auth<User>,
    Valid(input): Valid<UpdatePasswordInput>,
) -> laravel::Result<Redirect> {
    if let Some(existing_hash) = &user.password {
        let Some(current) = &input.current_password else {
            invalid!(current_password => "Please enter your current password.");
        };

        if !hash::check(current, existing_hash).await {
            invalid!(current_password => "Your current password is incorrect.");
        }
    }

    auth.update_password(&input.password).await?;
    inertia::flash("toast", "Password updated.")?;

    Ok(Redirect::back())
}
