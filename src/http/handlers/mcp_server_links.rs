use laravel::inertia;
use laravel::prelude::*;

use crate::actions::mcp_servers::link_shared_server;
use crate::models::{McpServer, User};

/// Adds a server another user shares to the current user's own servers.
pub async fn store(Authenticated(user): Authenticated<User>, mcp_server: McpServer) -> laravel::Result<Redirect> {
    laravel::abort_unless(mcp_server.is_offered_to_others() && mcp_server.user_id != user.id, 404)?;

    let existing =
        McpServer::first_where(McpServer::user_id.eq(user.id) & McpServer::linked_server_id.eq(mcp_server.id)).await?;
    let linked = match existing {
        Some(linked) => linked,
        None => {
            let linked = link_shared_server(&user, &mcp_server).await?;
            inertia::flash(
                "toast",
                format!("{} added. Assign it to a machine or project to use it.", linked.name),
            )?;
            linked
        }
    };

    Ok(Redirect::to(format!("/mcp-servers/{}", linked.id)))
}
