use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;

use crate::models::User;

pub async fn store(Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    update!(User::query().filter(User::id.eq(user.id)) {
        gateway_paused: true,
    })
    .await?;
    inertia::flash("toast", "Gateway paused. All MCP tool calls are now blocked.")?;

    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>) -> laravel::Result<Redirect> {
    update!(User::query().filter(User::id.eq(user.id)) {
        gateway_paused: false,
    })
    .await?;
    inertia::flash("toast", "Gateway resumed.")?;

    Ok(Redirect::back())
}
