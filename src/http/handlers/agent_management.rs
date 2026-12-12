use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;

use crate::models::User;

pub async fn store(Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    update!(User::query().filter(User::id.eq(user.id)) {
        agent_management_enabled: true,
    })
    .await?;
    inertia::flash("toast", "Agents can now manage mcp-manager through the gateway.")?;

    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    update!(User::query().filter(User::id.eq(user.id)) {
        agent_management_enabled: false,
    })
    .await?;
    inertia::flash("toast", "Agents can no longer manage mcp-manager.")?;

    Ok(Redirect::back())
}
