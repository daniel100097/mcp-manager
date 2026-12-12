use std::collections::BTreeMap;

use laravel::prelude::*;
use serde_json::json;

use crate::models::{MachineToken, User};

/// The user's usable tokens in full, keyed by token id. Tokens issued before secrets were stored have
/// none, and revoking erases it.
pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Response> {
    let tokens = MachineToken::query()
        .filter(MachineToken::user_id.eq(user.id) & MachineToken::revoked_at.is_null())
        .get()
        .await?;

    let secrets: BTreeMap<u64, String> = tokens
        .into_iter()
        .filter_map(|token| token.secret.map(|secret| (token.id, secret.as_str().to_owned())))
        .collect();

    // Secrets stay out of Inertia page props, which browsers keep in their history state...
    Ok(Json(json!({ "secrets": secrets })).with_header("cache-control", "no-store"))
}
