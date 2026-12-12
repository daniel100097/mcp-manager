use laravel::auth::Auth;
use laravel::auth::social::{self, Provider};
use laravel::inertia;
use laravel::prelude::*;

use crate::actions::social_auth::{SocialAuthOutcome, link_social_identity, resolve_or_register_social_user};
use crate::http::handlers::auth::login;
use crate::http::handlers::dashboard;
use crate::http::handlers::settings::profile;
use crate::models::User;

pub async fn redirect(Params(provider): Params<Provider>) -> laravel::Result<Redirect> {
    social::redirect(provider)
}

pub async fn callback(Params(provider): Params<Provider>, auth: Auth<User>) -> laravel::Result<Redirect> {
    let profile_data = match social::user(provider).await {
        Ok(user) => user,
        Err(social::Error::Denied) => {
            if auth.user().await?.is_some() {
                inertia::flash("toast", "SSO linking was cancelled.")?;
                return Ok(redirect!(profile::show));
            }

            return Ok(redirect!(login::show).with("status", "Sign-in was cancelled."));
        }
        Err(error) => return Err(error.into()),
    };

    if let Some(current_user) = auth.user().await? {
        match link_social_identity(&current_user, &profile_data).await? {
            Ok(()) => {
                inertia::flash("toast", "SSO account linked.")?;
            }
            Err(message) => {
                inertia::flash("toast", message)?;
            }
        }

        return Ok(redirect!(profile::show));
    }

    match resolve_or_register_social_user(&profile_data).await? {
        SocialAuthOutcome::Authenticated(user) => {
            auth.login(&user).remember(true).await?;
            Ok(Redirect::intended(dashboard::show, ()))
        }
        SocialAuthOutcome::EmailUnverified => {
            Ok(redirect!(login::show).with("status", "Your SSO provider did not confirm your email address."))
        }
        SocialAuthOutcome::AccountUnverified => Ok(redirect!(login::show).with(
            "status",
            "An unverified account with that email already exists. Sign in directly and link SSO in Account Settings.",
        )),
        SocialAuthOutcome::RegistrationDisabled => {
            Ok(redirect!(login::show).with("status", "New account registration is currently disabled."))
        }
        SocialAuthOutcome::DomainNotAllowed => {
            Ok(redirect!(login::show).with("status", "Sign-up is not permitted for your email domain."))
        }
    }
}
