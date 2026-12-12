use laravel::auth::social::{self, Provider};
use laravel::inertia;
use laravel::prelude::*;

use crate::models::{User, UserIdentity, UserIdentityPolicy};

pub async fn redirect(
    Authenticated(_user): Authenticated<User>,
    Params(provider): Params<Provider>,
) -> laravel::Result<Redirect> {
    social::redirect(provider)
}

pub async fn destroy(Authenticated(user): Authenticated<User>, identity: UserIdentity) -> laravel::Result<Redirect> {
    user.authorize(UserIdentityPolicy::delete, &identity).await?;

    let identity_count = UserIdentity::query()
        .filter(UserIdentity::user_id.eq(user.id))
        .count()
        .await?;

    if !user.has_password() && identity_count <= 1 {
        inertia::flash("toast", "Set a password before unlinking your only SSO sign-in method.")?;
        return Ok(Redirect::back());
    }

    identity.delete().await?;
    inertia::flash("toast", "SSO account unlinked.")?;

    Ok(Redirect::back())
}
