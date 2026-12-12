use std::collections::BTreeMap;

use laravel::db;
use laravel::inertia;
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::{Sometimes, invalid};

use crate::actions::mcp_servers::refresh_tool_names;
use crate::http::handlers::mcp_server_tool_prefixes::validated_tool_prefix;
use crate::models::{
    AUTH_MODE_NONE, AuthInjectionConfig, CREDENTIAL_KIND_STATIC_SECRET, Credential, LocalServerConfig, McpServer,
    McpServerPolicy, McpTool, NEW_TOOLS_ENABLE_ALL, SYNC_STATUS_PENDING, TRANSPORT_LOCAL_STDIO, User,
    is_valid_new_tools_mode, normalize_server_slug,
};

const MAX_ARGS: usize = 64;
const MAX_ENV_VARS: usize = 64;
const MAX_VALUE_CHARS: usize = 4_096;

#[laravel::input]
#[validate(authenticated)]
pub struct StoreLocalMcpServerInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[serde(default)]
    #[validate(max_length(64))]
    pub slug: Option<String>,
    #[serde(default)]
    #[validate(max_length(64))]
    pub tool_prefix: Option<String>,
    #[validate(required, max_length(512))]
    pub command: String,
    #[serde(default)]
    #[validate(max_length(16384))]
    pub args_text: Option<String>,
    #[serde(default)]
    #[validate(max_length(16384))]
    pub env_text: Option<String>,
    #[serde(default)]
    #[validate(max_length(512))]
    pub cwd: Option<String>,
    #[serde(default)]
    pub credential_id: Option<u64>,
    #[serde(default)]
    #[validate(max_length(128))]
    pub secret_env: Option<String>,
    // A browser leaves an unticked checkbox out of the form, so a missing value means "report as usual"...
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub default_new_tools_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i32>,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateLocalMcpServerInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[validate(required, max_length(512))]
    pub command: String,
    #[validate(max_length(16384))]
    pub args_text: Sometimes<Option<String>>,
    #[validate(max_length(16384))]
    pub env_text: Sometimes<Option<String>>,
    #[validate(max_length(512))]
    pub cwd: Sometimes<Option<String>>,
    pub credential_id: Sometimes<Option<u64>>,
    #[validate(max_length(128))]
    pub secret_env: Sometimes<Option<String>>,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub default_new_tools_mode: Option<String>,
    #[serde(default)]
    pub timeout_ms: Option<i32>,
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreLocalMcpServerInput>,
) -> laravel::Result<Redirect> {
    let new_tools_mode = input.default_new_tools_mode.as_deref().unwrap_or(NEW_TOOLS_ENABLE_ALL);
    if !is_valid_new_tools_mode(new_tools_mode) {
        invalid!(default_new_tools_mode => "Invalid default mode for newly discovered tools.");
    }

    let timeout_ms = input.timeout_ms.unwrap_or(30_000);
    validate_timeout(timeout_ms)?;

    let slug_source = input
        .slug
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(&input.name);
    let slug = match normalize_server_slug(slug_source) {
        Ok(slug) => slug,
        Err(message) => invalid!(slug => message),
    };

    let tool_prefix = validated_tool_prefix(user.id, input.tool_prefix.as_deref(), None).await?;

    let (mut local_config, credential_id) = build_local_config(
        user.id,
        &input.command,
        input.args_text.as_deref(),
        input.env_text.as_deref(),
        input.cwd.as_deref(),
        input.secret_env.as_deref(),
        input.credential_id,
    )
    .await?;
    local_config.local_only = input.local_only;

    let created = create!(McpServer {
        user_id: user.id,
        name: &input.name,
        slug: &slug,
        tool_prefix: &tool_prefix,
        endpoint_url: "",
        transport_mode: TRANSPORT_LOCAL_STDIO,
        auth_mode: AUTH_MODE_NONE,
        credential_id: credential_id,
        auth_injection_config: AuthInjectionConfig::default(),
        local_config: Some(local_config),
        default_new_tools_mode: new_tools_mode,
        sync_status: SYNC_STATUS_PENDING,
        timeout_ms: timeout_ms,
    })
    .await;

    let server = match created {
        Ok(server) => server,
        Err(err) if db::is_unique_violation(&err) => {
            invalid!(slug => "You already have an MCP server with that slug.");
        }
        Err(err) => return Err(err),
    };

    inertia::flash("toast", "Local MCP server added. Assign it to a machine to run it.")?;
    Ok(Redirect::to(format!("/mcp-servers/{}", server.id)))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut mcp_server: McpServer,
    Valid(input): Valid<UpdateLocalMcpServerInput>,
) -> laravel::Result<Redirect> {
    user.authorize(McpServerPolicy::update, &mcp_server).await?;
    laravel::abort_unless(mcp_server.is_local(), 404)?;

    let new_tools_mode = input
        .default_new_tools_mode
        .as_deref()
        .unwrap_or(&mcp_server.default_new_tools_mode)
        .to_owned();
    if !is_valid_new_tools_mode(&new_tools_mode) {
        invalid!(default_new_tools_mode => "Invalid default mode for newly discovered tools.");
    }

    let timeout_ms = input.timeout_ms.unwrap_or(mcp_server.timeout_ms);
    validate_timeout(timeout_ms)?;

    let current = mcp_server.local_config.clone().unwrap_or_default();
    let args_text = match &input.args_text {
        Sometimes::Present(text) => text.clone(),
        Sometimes::Missing => Some(current.args.join("\n")),
    };
    let env_text = match &input.env_text {
        Sometimes::Present(text) => text.clone(),
        Sometimes::Missing => Some(format_env(&current.env)),
    };
    let cwd = match &input.cwd {
        Sometimes::Present(cwd) => cwd.clone(),
        Sometimes::Missing => current.cwd.clone(),
    };
    let secret_env = match &input.secret_env {
        Sometimes::Present(name) => name.clone(),
        Sometimes::Missing => current.secret_env.clone(),
    };
    let requested_credential = match input.credential_id {
        Sometimes::Present(id) => id,
        Sometimes::Missing => mcp_server.credential_id,
    };

    let (mut local_config, credential_id) = build_local_config(
        user.id,
        &input.command,
        args_text.as_deref(),
        env_text.as_deref(),
        cwd.as_deref(),
        secret_env.as_deref(),
        requested_credential,
    )
    .await?;
    local_config.local_only = input.local_only;

    let becomes_local_only = input.local_only && !current.local_only;

    db::transaction(async |_tx| {
        update!(mcp_server {
            name: &input.name,
            credential_id: credential_id,
            local_config: Some(local_config),
            default_new_tools_mode: &new_tools_mode,
            timeout_ms: timeout_ms,
        })
        .await?;

        if becomes_local_only {
            forget_reported_tools(&mut mcp_server).await?;
        }

        Ok(())
    })
    .await?;

    if becomes_local_only {
        refresh_tool_names(user.id).await?;
    }

    inertia::flash("toast", "Local MCP server updated.")?;
    Ok(Redirect::back())
}

/// A server that turns local-only must not leave the tool definitions it reported earlier behind.
async fn forget_reported_tools(mcp_server: &mut McpServer) -> laravel::Result<()> {
    McpTool::query()
        .filter(McpTool::mcp_server_id.eq(mcp_server.id))
        .delete()
        .await?;

    update!(mcp_server {
        sync_status: SYNC_STATUS_PENDING,
        detected_protocol_version: None::<String>,
        last_synced_at: None::<laravel::time::Timestamp>,
        last_sync_error: None::<String>,
    })
    .await?;

    Ok(())
}

fn validate_timeout(timeout_ms: i32) -> laravel::Result<()> {
    if !(1_000..=60_000).contains(&timeout_ms) {
        invalid!(timeout_ms => "Timeout must be between 1,000 and 60,000 milliseconds.");
    }
    Ok(())
}

async fn build_local_config(
    user_id: u64,
    command: &str,
    args_text: Option<&str>,
    env_text: Option<&str>,
    cwd: Option<&str>,
    secret_env: Option<&str>,
    credential_id: Option<u64>,
) -> laravel::Result<(LocalServerConfig, Option<u64>)> {
    let command = command.trim();
    if command.contains(['\n', '\r', '\0']) {
        invalid!(command => "Command must be a single line.");
    }

    let args = parse_args(args_text.unwrap_or_default())?;
    let env = parse_env(env_text.unwrap_or_default())?;
    let cwd = cwd.map(str::trim).filter(|s| !s.is_empty()).map(ToOwned::to_owned);
    let secret_env = secret_env.map(str::trim).filter(|s| !s.is_empty());

    let credential_id = match (secret_env, credential_id) {
        (None, None) => None,
        (Some(_), None) => {
            invalid!(credential_id => "Select the credential to inject into this environment variable.");
        }
        (None, Some(_)) => {
            invalid!(secret_env => "Name the environment variable that receives the credential.");
        }
        (Some(name), Some(id)) => {
            if !is_valid_env_name(name) {
                invalid!(secret_env => "Environment variable names may only contain letters, numbers, and underscores.");
            }
            let owns_static_secret = Credential::query()
                .filter(
                    Credential::id.eq(id)
                        & Credential::user_id.eq(user_id)
                        & Credential::kind.eq(CREDENTIAL_KIND_STATIC_SECRET),
                )
                .exists()
                .await?;
            if !owns_static_secret {
                invalid!(credential_id => "Selected credential was not found or is not a static secret.");
            }
            Some(id)
        }
    };

    let config = LocalServerConfig {
        command: command.to_owned(),
        args,
        env,
        cwd,
        secret_env: secret_env.map(ToOwned::to_owned),
        local_only: false,
    };

    Ok((config, credential_id))
}

/// One argument per line, so arguments may contain spaces without any shell quoting rules.
fn parse_args(text: &str) -> laravel::Result<Vec<String>> {
    let args: Vec<String> = text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .map(ToOwned::to_owned)
        .collect();

    if args.len() > MAX_ARGS {
        invalid!(args_text => format!("A command may have at most {MAX_ARGS} arguments."));
    }
    if args
        .iter()
        .any(|arg| arg.chars().count() > MAX_VALUE_CHARS || arg.contains('\0'))
    {
        invalid!(args_text => "An argument is too long or contains invalid characters.");
    }

    Ok(args)
}

fn parse_env(text: &str) -> laravel::Result<BTreeMap<String, String>> {
    let mut env = BTreeMap::new();

    for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
        let Some((name, value)) = line.split_once('=') else {
            invalid!(env_text => format!("`{line}` is not in NAME=value form."));
        };
        let name = name.trim();
        if !is_valid_env_name(name) {
            invalid!(env_text => format!("`{name}` is not a valid environment variable name."));
        }
        if value.chars().count() > MAX_VALUE_CHARS || value.contains('\0') {
            invalid!(env_text => format!("The value of `{name}` is too long or contains invalid characters."));
        }
        env.insert(name.to_owned(), value.trim().to_owned());
    }

    if env.len() > MAX_ENV_VARS {
        invalid!(env_text => format!("A server may set at most {MAX_ENV_VARS} environment variables."));
    }

    Ok(env)
}

fn format_env(env: &BTreeMap<String, String>) -> String {
    env.iter()
        .map(|(name, value)| format!("{name}={value}"))
        .collect::<Vec<_>>()
        .join("\n")
}

fn is_valid_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
        && name.len() <= 128
}
