use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::{Machine, Project, User};

pub struct HandleInertiaRequests;

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let user: Option<User> = request.user().await?;

        let (auth_user, counts) = if let Some(user) = user {
            let machines_count = Machine::query()
                .filter(Machine::user_id.eq(user.id))
                .count()
                .await
                .unwrap_or(0);
            let projects_count = Project::query()
                .filter(Project::user_id.eq(user.id))
                .count()
                .await
                .unwrap_or(0);

            (
                Some(json!({
                    "id": user.id,
                    "name": user.name,
                    "email": user.email,
                    "email_verified_at": user.email_verified_at,
                    "gateway_paused": user.gateway_paused,
                    "has_password": user.has_password(),
                })),
                Some(json!({
                    "machines": machines_count,
                    "projects": projects_count,
                    "mcp_servers": 0,
                    "custom_tools": 0,
                })),
            )
        } else {
            (None, None)
        };

        Ok(props! {
            name => laravel::config().app.name.clone(),
            status => request.session().ok().and_then(|session| session.get::<String>("status")),
            auth => json!({ "user": auth_user }),
            counts => counts,
        })
    }

    fn error_page(&self) -> Option<&str> {
        Some("Error")
    }
}
