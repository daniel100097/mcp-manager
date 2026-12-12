use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;

use crate::actions::mcp_servers::sync_linked_servers;
use crate::models::{McpTool, McpToolPolicy, User};

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateMcpToolInput {
    pub is_enabled: bool,
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_tool: McpTool,
    Valid(input): Valid<UpdateMcpToolInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpToolPolicy::update, &mcp_tool).await?;

    update!(mcp_tool {
        is_enabled: input.is_enabled,
    })
    .await?;

    // A shared server only offers the tools its owner has enabled, so linked copies follow this toggle...
    sync_linked_servers(mcp_tool.mcp_server_id).await?;

    inertia::flash(
        "toast",
        if input.is_enabled {
            "Tool enabled."
        } else {
            "Tool disabled."
        },
    )?;

    Ok(Redirect::back())
}
