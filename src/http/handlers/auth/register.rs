use laravel::auth::{Auth, EmailVerification};
use laravel::hash::Password;
use laravel::inertia::{self, Page, props};
use laravel::model::create;
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::config::services::PlatformConfig;
use crate::http::handlers::dashboard;
use crate::models::User;
use crate::social;

#[laravel::input]
#[validate(anyone)]
pub struct RegisterInput {
    #[validate(required, max_length(255))]
    pub name: String,
    #[transform(lowercase)]
    #[validate(required, email, unique(User::email))]
    pub email: String,
    #[validate(required, password, confirmed)]
    pub password: Password,
}

pub async fn show() -> laravel::Result<Page> {
    let config = laravel::config();
    let platform = config.section::<PlatformConfig>();
    laravel::abort_if(!platform.allow_registration, 403)?;

    let sso_providers = social::configured_providers();

    Ok(inertia::render(
        "Auth/Register",
        props! {
            sso_providers,
        },
    ))
}

pub async fn store(
    auth: Auth<User>,
    verification: EmailVerification<User>,
    Valid(form): Valid<RegisterInput>,
) -> laravel::Result<Redirect> {
    let config = laravel::config();
    let platform = config.section::<PlatformConfig>();
    if !platform.allow_registration {
        return Err(laravel::abort(403));
    }

    if !platform.is_registration_allowed_for(&form.email) {
        invalid!(email => "Registration is not allowed for this email domain.");
    }

    let user = create!(User {
        name: &form.name,
        email: &form.email,
        password: &form.password,
    })
    .await?;

    auth.login(&user).await?;
    verification.send_link(&user).await?;

    Ok(redirect!(dashboard::show))
}
