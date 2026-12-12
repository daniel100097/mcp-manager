use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;

use crate::actions::mcp_servers::sync_linked_servers;
use crate::models::{McpServer, McpServerPolicy, User};

pub async fn store(Authenticated(user): Authenticated<User>, mut mcp_server: McpServer) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;
    // Sharing a local server would let other users' definitions run commands on this user's machines...
    laravel::abort_unless(!mcp_server.is_local() && !mcp_server.is_linked(), 404)?;

    update!(mcp_server { is_shared: true }).await?;
    sync_linked_servers(mcp_server.id).await?;

    inertia::flash("toast", format!("{} is now shared with all users.", mcp_server.name))?;
    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, mut mcp_server: McpServer) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    update!(mcp_server { is_shared: false }).await?;
    sync_linked_servers(mcp_server.id).await?;

    inertia::flash("toast", format!("{} is no longer shared.", mcp_server.name))?;
    Ok(Redirect::back())
}
