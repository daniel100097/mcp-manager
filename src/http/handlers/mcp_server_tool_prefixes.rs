use laravel::inertia;
use laravel::model::update;
use laravel::prelude::*;
use laravel::validation::invalid;

use crate::actions::mcp_servers::refresh_tool_names;
use crate::models::{McpServer, McpServerPolicy, User, normalize_server_slug};

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateToolPrefixInput {
    #[serde(default)]
    #[validate(max_length(64))]
    pub tool_prefix: Option<String>,
}

/// Sets or clears what a server's tools are prefixed with, and renames its tools to match.
pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_server: McpServer,
    Valid(input): Valid<UpdateToolPrefixInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;

    let tool_prefix = validated_tool_prefix(user.id, input.tool_prefix.as_deref(), Some(mcp_server.id)).await?;

    update!(mcp_server {
        tool_prefix: &tool_prefix,
    })
    .await?;
    refresh_tool_names(user.id).await?;

    let message = if tool_prefix.is_empty() {
        format!("Tools of {} now go by their own names.", mcp_server.name)
    } else {
        format!("Tools of {} are now named {tool_prefix}__….", mcp_server.name)
    };
    inertia::flash("toast", message)?;
    Ok(Redirect::back())
}

/// Normalizes a submitted tool prefix. Empty means no prefix; a prefix must be unique among the user's
/// servers so that it tells them apart.
pub async fn validated_tool_prefix(user_id: u64, raw: Option<&str>, server_id: Option<u64>) -> laravel::Result<String> {
    let Some(raw) = raw.map(str::trim).filter(|raw| !raw.is_empty()) else {
        return Ok(String::new());
    };

    let tool_prefix = match normalize_server_slug(raw) {
        Ok(tool_prefix) => tool_prefix,
        Err(message) => invalid!(tool_prefix => message.replace("Slug", "Prefix")),
    };

    let mut same_prefix =
        McpServer::query().filter(McpServer::user_id.eq(user_id) & McpServer::tool_prefix.eq(&tool_prefix));
    if let Some(server_id) = server_id {
        same_prefix = same_prefix.filter(McpServer::id.ne(server_id));
    }
    if same_prefix.exists().await? {
        invalid!(tool_prefix => "Another of your MCP servers already uses that prefix.");
    }

    Ok(tool_prefix)
}
