use laravel::inertia;
use laravel::prelude::*;

use crate::actions::mcp_servers::sync_tools;
use crate::models::{McpServer, McpServerPolicy, SYNC_STATUS_OK, User};

pub async fn store(Authenticated(user): Authenticated<User>, mcp_server: McpServer) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    let outcome = sync_tools(mcp_server.id).await?;
    if mcp_server.is_local() {
        inertia::flash("toast", outcome.error.unwrap_or_default())?;
    } else if outcome.status == SYNC_STATUS_OK {
        inertia::flash(
            "toast",
            format!("Synced {} tool(s) from {}.", outcome.tool_count, mcp_server.name),
        )?;
    } else {
        let msg = outcome
            .error
            .unwrap_or_else(|| "Failed to sync tools from upstream MCP server.".to_owned());
        inertia::flash("toast", format!("Sync failed: {msg}"))?;
    }

    Ok(Redirect::back())
}
