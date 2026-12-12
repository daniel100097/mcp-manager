use laravel::prelude::*;
use serde_json::json;

use crate::models::{MachineToken, MachineTokenPolicy, User};

pub async fn show(Authenticated(user): Authenticated<User>, token: MachineToken) -> laravel::Result<Response> {
    user.authorize(MachineTokenPolicy::view, &token).await?;

    // Tokens issued before secrets were stored, and revoked tokens, have nothing to reveal...
    let secret = token.secret.as_ref().or_abort(404)?;

    Ok(Json(json!({ "plaintext": secret.as_str() })).with_header("cache-control", "no-store"))
}
