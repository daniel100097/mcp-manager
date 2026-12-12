use laravel::inertia::{self, Props, props};
use laravel::prelude::*;
use serde_json::json;

use crate::models::{CustomTool, Machine, McpServer, Project, User};

pub struct HandleInertiaRequests;

impl inertia::Middleware for HandleInertiaRequests {
    async fn share(&self, request: &Request) -> laravel::Result<Props> {
        let user: Option<User> = request.user().await?;

        let (auth_user, counts) = if let Some(user) = user {
            let machines_count = Machine::query().filter(Machine::user_id.eq(user.id)).count().await?;
            let projects_count = Project::query().filter(Project::user_id.eq(user.id)).count().await?;
            let mcp_servers_count = McpServer::query()
                .filter(McpServer::user_id.eq(user.id))
                .count()
                .await?;
            let custom_tools_count = CustomTool::query()
                .filter(CustomTool::user_id.eq(user.id))
                .count()
                .await?;

            (
                Some(json!({
                    "id": user.id,
                    "name": user.name,
                    "email": user.email,
                    "email_verified_at": user.email_verified_at,
                    "gateway_paused": user.gateway_paused,
                    "agent_management_enabled": user.agent_management_enabled,
                    "has_password": user.has_password(),
                })),
                Some(json!({
                    "machines": machines_count,
                    "projects": projects_count,
                    "mcp_servers": mcp_servers_count,
                    "custom_tools": custom_tools_count,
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
