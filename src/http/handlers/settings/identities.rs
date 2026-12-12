use laravel::auth::social::{self, Provider};
use laravel::db;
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

    let user_id = user.id;
    let unlinked = db::transaction(async |_tx| {
        let fresh_user = User::find_or_fail(user_id).await?;
        let identity_count = UserIdentity::query()
            .filter(UserIdentity::user_id.eq(user_id))
            .count()
            .await?;

        if !fresh_user.has_password() && identity_count <= 1 {
            return Ok(false);
        }

        identity.delete().await?;
        Ok(true)
    })
    .await?;

    if !unlinked {
        inertia::flash("toast", "Set a password before unlinking your only SSO sign-in method.")?;
        return Ok(Redirect::back());
    }

    inertia::flash("toast", "SSO account unlinked.")?;

    Ok(Redirect::back())
}
