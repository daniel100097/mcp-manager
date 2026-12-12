//! Built-in gateway tools that let an agent manage its owner's mcp-manager setup. They are offered only
//! while the owner has switched agent management on, and they never return a stored secret.

use std::collections::BTreeMap;

use http::{HeaderName, HeaderValue};
use laravel::db;
use laravel::model::{create, update};
use rmcp::model::{JsonObject, Tool};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::actions::mcp_servers::{sync_linked_servers, sync_tools};
use crate::config::services::PlatformConfig;
use crate::jobs::SyncMcpToolsJob;
use crate::models::{
    AUTH_MODE_BEARER_TOKEN, AUTH_MODE_CUSTOM_HEADER, AUTH_MODE_NONE, AUTH_MODE_QUERY_PARAM, AuthInjectionConfig,
    CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload, CustomTool, HostAllowlist, LocalServerConfig,
    Machine, McpAssignment, McpServer, McpTool, Project, SYNC_STATUS_PENDING, TRANSPORT_LOCAL_STDIO,
    normalize_project_key, normalize_server_slug, slugify_credential,
};
use crate::services::gateway::GatewayContext;
use crate::services::ssrf;
use crate::services::upstream_mcp::{self, FORBIDDEN_CUSTOM_HEADERS};

const GET_SETUP: &str = "mcp_manager__get_setup";
const SET_SERVER_ENABLED: &str = "mcp_manager__set_server_enabled";
const SET_TOOL_ENABLED: &str = "mcp_manager__set_tool_enabled";
const ASSIGN: &str = "mcp_manager__assign";
const UNASSIGN: &str = "mcp_manager__unassign";
const CREATE_REMOTE_SERVER: &str = "mcp_manager__create_remote_server";
const CREATE_LOCAL_SERVER: &str = "mcp_manager__create_local_server";
const SET_CREDENTIAL: &str = "mcp_manager__set_credential";
const SYNC_SERVER: &str = "mcp_manager__sync_server";

const TOOL_NAMES: &[&str] = &[
    GET_SETUP,
    SET_SERVER_ENABLED,
    SET_TOOL_ENABLED,
    ASSIGN,
    UNASSIGN,
    CREATE_REMOTE_SERVER,
    CREATE_LOCAL_SERVER,
    SET_CREDENTIAL,
    SYNC_SERVER,
];

pub fn is_management_tool(name: &str) -> bool {
    TOOL_NAMES.contains(&name)
}

pub fn tool_definitions() -> Vec<Tool> {
    let scope = json!({
        "server": { "type": "string", "description": "Slug of the MCP server (give this or custom_tool)" },
        "custom_tool": { "type": "string", "description": "Slug of the custom tool (give this or server)" },
        "machine": { "type": "string", "description": "Slug of the machine (give this or project)" },
        "project": { "type": "string", "description": "Key of the project (give this or machine)" },
    });
    let mut assign_properties = scope.clone();
    assign_properties["enabled"] = json!({
        "type": "boolean",
        "description": "Projects only: false keeps a server the machine has out of this project. Default true."
    });

    let definitions = json!([
        {
            "name": GET_SETUP,
            "description": "Show this mcp-manager account's setup: machines, projects, MCP servers with their tools, custom tools, where each is added, and the names of stored credentials. Never returns secrets.",
            "inputSchema": { "type": "object", "properties": {} }
        },
        {
            "name": SET_SERVER_ENABLED,
            "description": "Switch an MCP server on or off everywhere it is added.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "server": { "type": "string", "description": "Slug of the MCP server" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["server", "enabled"]
            }
        },
        {
            "name": SET_TOOL_ENABLED,
            "description": "Switch one tool on or off everywhere its MCP server is added. Takes the tool name as listed by the gateway.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tool": { "type": "string", "description": "Gateway name of the tool" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["tool", "enabled"]
            }
        },
        {
            "name": ASSIGN,
            "description": "Add an MCP server or custom tool to a machine (available there in every project) or to a project (available on every machine working on it).",
            "inputSchema": { "type": "object", "properties": assign_properties }
        },
        {
            "name": UNASSIGN,
            "description": "Remove an MCP server or custom tool from a machine or project.",
            "inputSchema": { "type": "object", "properties": scope }
        },
        {
            "name": CREATE_REMOTE_SERVER,
            "description": "Register a remote Streamable HTTP MCP server. A secret given here is stored as a new credential and can not be read back. OAuth servers must be connected in the web UI.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "slug": { "type": "string", "description": "Optional short identifier; derived from the name by default" },
                    "endpoint_url": { "type": "string", "description": "HTTPS URL of the MCP endpoint" },
                    "auth_mode": { "type": "string", "enum": ["none", "bearer_token", "custom_header", "query_param"], "description": "Default none" },
                    "secret": { "type": "string", "description": "Token or key for auth_mode other than none" },
                    "header_name": { "type": "string", "description": "For custom_header" },
                    "scheme": { "type": "string", "description": "Optional prefix for custom_header, e.g. Token" },
                    "query_param": { "type": "string", "description": "For query_param" }
                },
                "required": ["name", "endpoint_url"]
            }
        },
        {
            "name": CREATE_LOCAL_SERVER,
            "description": "Register a stdio MCP server and add it to the machine this agent runs on, where mcp-manager bridge starts it at its next tool listing.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string" },
                    "slug": { "type": "string", "description": "Optional short identifier; derived from the name by default" },
                    "command": { "type": "string", "description": "Executable, resolved through PATH on the machine" },
                    "args": { "type": "array", "items": { "type": "string" } },
                    "env": { "type": "object", "additionalProperties": { "type": "string" }, "description": "Plain environment variables; not for secrets" },
                    "cwd": { "type": "string" },
                    "secret_env": { "type": "string", "description": "Environment variable that receives `secret`" },
                    "secret": { "type": "string", "description": "Stored as a new credential; can not be read back" },
                    "local_only": { "type": "boolean", "description": "Keep this server's tools and calls on the machine, unknown to mcp-manager" }
                },
                "required": ["name", "command"]
            }
        },
        {
            "name": SET_CREDENTIAL,
            "description": "Store a secret as a credential, or replace the secret of the credential with that name. The value can not be read back.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "Name of the credential" },
                    "secret": { "type": "string" }
                },
                "required": ["name", "secret"]
            }
        },
        {
            "name": SYNC_SERVER,
            "description": "Fetch the current tool list of a remote MCP server.",
            "inputSchema": {
                "type": "object",
                "properties": { "server": { "type": "string", "description": "Slug of the MCP server" } },
                "required": ["server"]
            }
        }
    ]);

    serde_json::from_value(definitions).unwrap_or_default()
}

/// Runs one management tool. `Ok(Err(..))` is a message for the agent, such as a missing server.
pub async fn call(
    gateway: &GatewayContext,
    name: &str,
    arguments: JsonObject,
) -> laravel::Result<Result<Value, String>> {
    let arguments = Value::Object(arguments);

    match name {
        GET_SETUP => Ok(Ok(setup(gateway).await?)),
        SET_SERVER_ENABLED => with_arguments(arguments, |input| set_server_enabled(gateway, input)).await,
        SET_TOOL_ENABLED => with_arguments(arguments, |input| set_tool_enabled(gateway, input)).await,
        ASSIGN => with_arguments(arguments, |input| assign(gateway, input)).await,
        UNASSIGN => with_arguments(arguments, |input| unassign(gateway, input)).await,
        CREATE_REMOTE_SERVER => with_arguments(arguments, |input| create_remote_server(gateway, input)).await,
        CREATE_LOCAL_SERVER => with_arguments(arguments, |input| create_local_server(gateway, input)).await,
        SET_CREDENTIAL => with_arguments(arguments, |input| set_credential(gateway, input)).await,
        SYNC_SERVER => with_arguments(arguments, |input| sync_server(gateway, input)).await,
        _ => Ok(Err(format!("Unknown management tool `{name}`."))),
    }
}

async fn with_arguments<T, F, Fut>(arguments: Value, run: F) -> laravel::Result<Result<Value, String>>
where
    T: DeserializeOwned,
    F: FnOnce(T) -> Fut,
    Fut: Future<Output = laravel::Result<Result<Value, String>>>,
{
    match serde_json::from_value(arguments) {
        Ok(input) => run(input).await,
        Err(err) => Ok(Err(format!("Invalid arguments: {err}"))),
    }
}

async fn setup(gateway: &GatewayContext) -> laravel::Result<Value> {
    let user_id = gateway.user_id;
    let machines = Machine::query()
        .filter(Machine::user_id.eq(user_id))
        .order_by(Machine::slug.asc())
        .get()
        .await?;
    let projects = Project::query()
        .filter(Project::user_id.eq(user_id))
        .order_by(Project::project_key.asc())
        .get()
        .await?;
    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(user_id))
        .order_by(McpServer::slug.asc())
        .get()
        .await?;
    let tools = McpTool::query()
        .filter(McpTool::user_id.eq(user_id) & McpTool::is_removed_upstream.eq(false))
        .order_by(McpTool::exposed_name.asc())
        .get()
        .await?;
    let custom_tools = CustomTool::query()
        .filter(CustomTool::user_id.eq(user_id))
        .order_by(CustomTool::slug.asc())
        .get()
        .await?;
    let credentials = Credential::query()
        .filter(Credential::user_id.eq(user_id))
        .order_by(Credential::slug.asc())
        .get()
        .await?;
    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(user_id))
        .get()
        .await?;

    let machine_slugs: BTreeMap<u64, &str> = machines
        .iter()
        .map(|machine| (machine.id, machine.slug.as_str()))
        .collect();
    let project_keys: BTreeMap<u64, &str> = projects
        .iter()
        .map(|project| (project.id, project.project_key.as_str()))
        .collect();
    let credential_names: BTreeMap<u64, &str> = credentials
        .iter()
        .map(|credential| (credential.id, credential.name.as_str()))
        .collect();

    let added_to = |is_target: &dyn Fn(&McpAssignment) -> bool| {
        let on_machines: Vec<&str> = assignments
            .iter()
            .filter(|assignment| is_target(assignment))
            .filter_map(|assignment| assignment.machine_id.and_then(|id| machine_slugs.get(&id).copied()))
            .collect();
        let on_projects: Vec<Value> = assignments
            .iter()
            .filter(|assignment| is_target(assignment))
            .filter_map(|assignment| {
                let key = assignment.project_id.and_then(|id| project_keys.get(&id).copied())?;
                Some(json!({ "project": key, "enabled": assignment.is_enabled }))
            })
            .collect();
        (on_machines, on_projects)
    };

    let servers: Vec<Value> = servers
        .iter()
        .map(|server| {
            let (on_machines, on_projects) = added_to(&|assignment| assignment.mcp_server_id == Some(server.id));
            let server_tools: Vec<Value> = tools
                .iter()
                .filter(|tool| tool.mcp_server_id == server.id)
                .map(|tool| json!({ "name": tool.exposed_name, "enabled": tool.is_enabled }))
                .collect();
            let kind = if server.is_local() {
                "local"
            } else if server.is_linked() {
                "shared_by_another_user"
            } else {
                "remote"
            };

            json!({
                "slug": server.slug,
                "name": server.name,
                "tool_prefix": server.tool_prefix,
                "kind": kind,
                "enabled": server.is_enabled,
                // Only the host: a URL's path or query may carry a secret...
                "endpoint_host": url::Url::parse(&server.endpoint_url).ok().and_then(|url| url.host_str().map(ToOwned::to_owned)),
                "command": server.local_config.as_ref().map(|config| &config.command),
                "local_only": server.is_local_only(),
                "credential": server.credential_id.and_then(|id| credential_names.get(&id).copied()),
                "tools": server_tools,
                "added_to_machines": on_machines,
                "added_to_projects": on_projects,
            })
        })
        .collect();

    let custom_tools: Vec<Value> = custom_tools
        .iter()
        .map(|tool| {
            let (on_machines, on_projects) = added_to(&|assignment| assignment.custom_tool_id == Some(tool.id));
            json!({
                "slug": tool.slug,
                "name": tool.name,
                "tool": tool.exposed_name,
                "enabled": tool.is_enabled,
                "added_to_machines": on_machines,
                "added_to_projects": on_projects,
            })
        })
        .collect();

    Ok(json!({
        "this_connection": {
            "machine": machine_slugs.get(&gateway.machine_id),
            "project": gateway.project_key,
            "agent": gateway.agent_slug,
        },
        "machines": machines.iter().map(|machine| json!({ "slug": machine.slug, "name": machine.name, "enabled": machine.is_enabled })).collect::<Vec<_>>(),
        "projects": projects.iter().map(|project| json!({ "key": project.project_key, "name": project.name })).collect::<Vec<_>>(),
        "mcp_servers": servers,
        "custom_tools": custom_tools,
        "credentials": credentials.iter().map(|credential| json!({ "name": credential.name, "kind": credential.kind })).collect::<Vec<_>>(),
    }))
}

#[derive(Deserialize)]
struct ServerSwitch {
    server: String,
    enabled: bool,
}

async fn set_server_enabled(gateway: &GatewayContext, input: ServerSwitch) -> laravel::Result<Result<Value, String>> {
    let Some(mut server) = find_server(gateway.user_id, &input.server).await? else {
        return Ok(Err(unknown("MCP server", &input.server)));
    };

    update!(server {
        is_enabled: input.enabled
    })
    .await?;
    upstream_mcp::session_pool().evict_server(server.id).await;

    Ok(Ok(json!({ "server": server.slug, "enabled": server.is_enabled })))
}

#[derive(Deserialize)]
struct ToolSwitch {
    tool: String,
    enabled: bool,
}

async fn set_tool_enabled(gateway: &GatewayContext, input: ToolSwitch) -> laravel::Result<Result<Value, String>> {
    let user_id = gateway.user_id;

    if let Some(mut tool) =
        CustomTool::first_where(CustomTool::user_id.eq(user_id) & CustomTool::exposed_name.eq(&input.tool)).await?
    {
        update!(tool {
            is_enabled: input.enabled
        })
        .await?;
        return Ok(Ok(json!({ "tool": tool.exposed_name, "enabled": tool.is_enabled })));
    }

    let Some(mut tool) =
        McpTool::first_where(McpTool::user_id.eq(user_id) & McpTool::exposed_name.eq(&input.tool)).await?
    else {
        return Ok(Err(unknown("tool", &input.tool)));
    };

    update!(tool {
        is_enabled: input.enabled
    })
    .await?;
    sync_linked_servers(tool.mcp_server_id).await?;

    Ok(Ok(json!({ "tool": tool.exposed_name, "enabled": tool.is_enabled })))
}

#[derive(Deserialize)]
struct Placement {
    server: Option<String>,
    custom_tool: Option<String>,
    machine: Option<String>,
    project: Option<String>,
    enabled: Option<bool>,
}

/// What a placement refers to once its slugs are resolved against the caller's account.
struct ResolvedPlacement {
    server: Option<McpServer>,
    custom_tool_id: Option<u64>,
    machine_id: Option<u64>,
    project_id: Option<u64>,
    label: String,
    scope: String,
}

async fn resolve_placement(user_id: u64, input: &Placement) -> laravel::Result<Result<ResolvedPlacement, String>> {
    let (server, custom_tool_id, label) = match (&input.server, &input.custom_tool) {
        (Some(slug), None) => match find_server(user_id, slug).await? {
            Some(server) => {
                let label = server.slug.clone();
                (Some(server), None, label)
            }
            None => return Ok(Err(unknown("MCP server", slug))),
        },
        (None, Some(slug)) => {
            match CustomTool::first_where(CustomTool::user_id.eq(user_id) & CustomTool::slug.eq(slug)).await? {
                Some(tool) => (None, Some(tool.id), tool.slug),
                None => return Ok(Err(unknown("custom tool", slug))),
            }
        }
        _ => return Ok(Err("Give exactly one of `server` or `custom_tool`.".to_owned())),
    };

    let (machine_id, project_id, scope) = match (&input.machine, &input.project) {
        (Some(slug), None) => {
            match Machine::first_where(Machine::user_id.eq(user_id) & Machine::slug.eq(slug)).await? {
                Some(machine) => (Some(machine.id), None, format!("machine `{}`", machine.slug)),
                None => return Ok(Err(unknown("machine", slug))),
            }
        }
        (None, Some(key)) => {
            let normalized = normalize_project_key(key).unwrap_or_default();
            match Project::first_where(Project::user_id.eq(user_id) & Project::project_key.eq(&normalized)).await? {
                Some(project) => (None, Some(project.id), format!("project `{}`", project.project_key)),
                None => return Ok(Err(unknown("project", key))),
            }
        }
        _ => return Ok(Err("Give exactly one of `machine` or `project`.".to_owned())),
    };

    Ok(Ok(ResolvedPlacement {
        server,
        custom_tool_id,
        machine_id,
        project_id,
        label,
        scope,
    }))
}

async fn existing_assignment(user_id: u64, placement: &ResolvedPlacement) -> laravel::Result<Option<McpAssignment>> {
    let assignments = McpAssignment::query()
        .filter(McpAssignment::user_id.eq(user_id))
        .get()
        .await?;
    let server_id = placement.server.as_ref().map(|server| server.id);

    Ok(assignments.into_iter().find(|assignment| {
        assignment.mcp_server_id == server_id
            && assignment.custom_tool_id == placement.custom_tool_id
            && assignment.machine_id == placement.machine_id
            && assignment.project_id == placement.project_id
    }))
}

async fn assign(gateway: &GatewayContext, input: Placement) -> laravel::Result<Result<Value, String>> {
    let placement = match resolve_placement(gateway.user_id, &input).await? {
        Ok(placement) => placement,
        Err(message) => return Ok(Err(message)),
    };

    if let Some(server) = placement.server.as_ref().filter(|server| server.is_local()) {
        // The bridge hands a local server's stored secret to the machine and runs its command there,
        // so an agent may neither pull such a secret to itself nor start commands on other machines...
        if server.credential_id.is_some() {
            return Ok(Err(format!(
                "`{}` injects a stored credential. Add it in the web UI.",
                server.slug
            )));
        }
        if placement.machine_id != Some(gateway.machine_id) {
            return Ok(Err(format!(
                "`{}` is a local server. Through these tools it can only be added to the machine this agent runs on.",
                server.slug
            )));
        }
    }

    let is_enabled = placement.machine_id.is_some() || input.enabled.unwrap_or(true);

    match existing_assignment(gateway.user_id, &placement).await? {
        Some(mut assignment) => {
            update!(assignment { is_enabled: is_enabled }).await?;
        }
        None => {
            create!(McpAssignment {
                user_id: gateway.user_id,
                mcp_server_id: placement.server.as_ref().map(|server| server.id),
                custom_tool_id: placement.custom_tool_id,
                machine_id: placement.machine_id,
                project_id: placement.project_id,
                is_enabled: is_enabled,
            })
            .await?;
        }
    }

    Ok(Ok(
        json!({ "added": placement.label, "to": placement.scope, "enabled": is_enabled }),
    ))
}

async fn unassign(gateway: &GatewayContext, input: Placement) -> laravel::Result<Result<Value, String>> {
    let placement = match resolve_placement(gateway.user_id, &input).await? {
        Ok(placement) => placement,
        Err(message) => return Ok(Err(message)),
    };

    let Some(assignment) = existing_assignment(gateway.user_id, &placement).await? else {
        return Ok(Err(format!(
            "`{}` is not added to {}.",
            placement.label, placement.scope
        )));
    };
    assignment.delete().await?;

    Ok(Ok(json!({ "removed": placement.label, "from": placement.scope })))
}

#[derive(Deserialize)]
struct NewRemoteServer {
    name: String,
    slug: Option<String>,
    endpoint_url: String,
    auth_mode: Option<String>,
    secret: Option<String>,
    header_name: Option<String>,
    scheme: Option<String>,
    query_param: Option<String>,
}

async fn create_remote_server(
    gateway: &GatewayContext,
    input: NewRemoteServer,
) -> laravel::Result<Result<Value, String>> {
    let allow_private = laravel::config()
        .section::<PlatformConfig>()
        .allow_private_upstream_urls;
    if let Err(err) = ssrf::validate_outbound_url(&input.endpoint_url, allow_private) {
        return Ok(Err(err.to_string()));
    }

    let slug = match server_slug(&input.name, input.slug.as_deref()) {
        Ok(slug) => slug,
        Err(message) => return Ok(Err(message)),
    };

    let auth_mode = input.auth_mode.as_deref().unwrap_or(AUTH_MODE_NONE);
    let secret = input
        .secret
        .as_deref()
        .map(str::trim)
        .filter(|secret| !secret.is_empty());
    let header_name = input
        .header_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    let query_param = input
        .query_param
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());

    match auth_mode {
        AUTH_MODE_NONE => {}
        AUTH_MODE_BEARER_TOKEN | AUTH_MODE_CUSTOM_HEADER | AUTH_MODE_QUERY_PARAM if secret.is_none() => {
            return Ok(Err(format!("`secret` is required for auth_mode `{auth_mode}`.")));
        }
        AUTH_MODE_BEARER_TOKEN => {}
        AUTH_MODE_CUSTOM_HEADER => {
            let Some(name) = header_name else {
                return Ok(Err(
                    "`header_name` is required for auth_mode `custom_header`.".to_owned()
                ));
            };
            let lower = name.to_ascii_lowercase();
            if FORBIDDEN_CUSTOM_HEADERS.contains(&lower.as_str()) || HeaderName::from_bytes(lower.as_bytes()).is_err() {
                return Ok(Err(format!("`{name}` can not be used as the header name.")));
            }
            if input
                .scheme
                .as_deref()
                .is_some_and(|scheme| HeaderValue::from_str(scheme).is_err())
            {
                return Ok(Err(
                    "`scheme` contains characters that are not allowed in a header.".to_owned()
                ));
            }
        }
        AUTH_MODE_QUERY_PARAM => {
            if query_param.is_none() {
                return Ok(Err("`query_param` is required for auth_mode `query_param`.".to_owned()));
            }
        }
        other => {
            return Ok(Err(format!(
                "auth_mode `{other}` is not supported here. OAuth servers are connected in the web UI."
            )));
        }
    }

    let auth_injection_config = AuthInjectionConfig {
        header_name: header_name.map(ToOwned::to_owned),
        scheme: input
            .scheme
            .as_deref()
            .map(str::trim)
            .filter(|scheme| !scheme.is_empty())
            .map(ToOwned::to_owned),
        query_param: query_param.map(ToOwned::to_owned),
        ..Default::default()
    };
    let stored_secret = if auth_mode == AUTH_MODE_NONE { None } else { secret };

    let created = db::transaction(async |_tx| {
        let credential_id = match stored_secret {
            Some(secret) => Some(
                create_credential(gateway.user_id, &format!("{} secret", input.name), secret)
                    .await?
                    .id,
            ),
            None => None,
        };

        create!(McpServer {
            user_id: gateway.user_id,
            name: input.name.trim(),
            slug: &slug,
            endpoint_url: input.endpoint_url.trim(),
            auth_mode: auth_mode,
            credential_id: credential_id,
            auth_injection_config: auth_injection_config,
            sync_status: SYNC_STATUS_PENDING,
        })
        .await
    })
    .await;

    let server = match created {
        Ok(server) => server,
        Err(err) if db::is_unique_violation(&err) => return Ok(Err(slug_taken(&slug))),
        Err(err) => return Err(err),
    };

    SyncMcpToolsJob {
        mcp_server_id: server.id,
    }
    .dispatch()
    .await?;

    Ok(Ok(json!({
        "server": server.slug,
        "next": "Its tools are being fetched. Add it to a machine or project with mcp_manager__assign.",
    })))
}

#[derive(Deserialize)]
struct NewLocalServer {
    name: String,
    slug: Option<String>,
    command: String,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
    cwd: Option<String>,
    secret_env: Option<String>,
    secret: Option<String>,
    #[serde(default)]
    local_only: bool,
}

async fn create_local_server(
    gateway: &GatewayContext,
    input: NewLocalServer,
) -> laravel::Result<Result<Value, String>> {
    let slug = match server_slug(&input.name, input.slug.as_deref()) {
        Ok(slug) => slug,
        Err(message) => return Ok(Err(message)),
    };

    let command = input.command.trim();
    if command.is_empty() || command.contains(['\n', '\r', '\0']) {
        return Ok(Err("`command` must be a single non-empty line.".to_owned()));
    }
    if let Some(name) = input
        .env
        .keys()
        .chain(input.secret_env.iter())
        .find(|name| !is_env_name(name))
    {
        return Ok(Err(format!("`{name}` is not a valid environment variable name.")));
    }

    let secret = input
        .secret
        .as_deref()
        .map(str::trim)
        .filter(|secret| !secret.is_empty());
    let secret_env = input
        .secret_env
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty());
    if secret.is_some() != secret_env.is_some() {
        return Ok(Err("Give `secret` and `secret_env` together, or neither.".to_owned()));
    }

    let local_config = LocalServerConfig {
        command: command.to_owned(),
        args: input.args,
        env: input.env,
        cwd: input.cwd.map(|cwd| cwd.trim().to_owned()).filter(|cwd| !cwd.is_empty()),
        secret_env: secret_env.map(ToOwned::to_owned),
        local_only: input.local_only,
    };

    let created = db::transaction(async |_tx| {
        let credential_id = match secret {
            Some(secret) => Some(
                create_credential(gateway.user_id, &format!("{} secret", input.name), secret)
                    .await?
                    .id,
            ),
            None => None,
        };

        let server = create!(McpServer {
            user_id: gateway.user_id,
            name: input.name.trim(),
            slug: &slug,
            endpoint_url: "",
            transport_mode: TRANSPORT_LOCAL_STDIO,
            auth_mode: AUTH_MODE_NONE,
            credential_id: credential_id,
            auth_injection_config: AuthInjectionConfig::default(),
            local_config: Some(local_config),
            sync_status: SYNC_STATUS_PENDING,
        })
        .await?;

        // Added here rather than through `assign`, which refuses local servers that carry a secret:
        // this secret was just supplied by the agent, so delivering it to the agent's machine reveals nothing...
        create!(McpAssignment {
            user_id: gateway.user_id,
            mcp_server_id: Some(server.id),
            custom_tool_id: None::<u64>,
            machine_id: Some(gateway.machine_id),
            project_id: None::<u64>,
        })
        .await?;

        Ok(server)
    })
    .await;

    match created {
        Ok(server) => Ok(Ok(json!({
            "server": server.slug,
            "added_to": "this machine",
            "next": "mcp-manager bridge starts it at its next tool listing.",
        }))),
        Err(err) if db::is_unique_violation(&err) => Ok(Err(slug_taken(&slug))),
        Err(err) => Err(err),
    }
}

#[derive(Deserialize)]
struct NewSecret {
    name: String,
    secret: String,
}

async fn set_credential(gateway: &GatewayContext, input: NewSecret) -> laravel::Result<Result<Value, String>> {
    let name = input.name.trim();
    let secret = input.secret.trim();
    if name.is_empty() || secret.is_empty() {
        return Ok(Err("`name` and `secret` must not be empty.".to_owned()));
    }

    let existing = Credential::first_where(
        Credential::user_id.eq(gateway.user_id)
            & (Credential::name.eq(name) | Credential::slug.eq(slugify_credential(name))),
    )
    .await?;

    let Some(mut credential) = existing else {
        let credential = create_credential(gateway.user_id, name, secret).await?;
        return Ok(Ok(json!({ "credential": credential.name, "stored": "created" })));
    };

    if credential.kind != CREDENTIAL_KIND_STATIC_SECRET {
        return Ok(Err(format!(
            "`{}` is an OAuth credential. It is managed by connecting its server in the web UI.",
            credential.name
        )));
    }

    update!(credential {
        secret_payload: CredentialPayload::static_secret(secret),
    })
    .await?;
    upstream_mcp::session_pool()
        .evict_servers_using_credential(credential.id)
        .await?;

    Ok(Ok(json!({ "credential": credential.name, "stored": "replaced" })))
}

#[derive(Deserialize)]
struct ServerRef {
    server: String,
}

async fn sync_server(gateway: &GatewayContext, input: ServerRef) -> laravel::Result<Result<Value, String>> {
    let Some(server) = find_server(gateway.user_id, &input.server).await? else {
        return Ok(Err(unknown("MCP server", &input.server)));
    };

    let outcome = sync_tools(server.id).await?;

    Ok(Ok(json!({
        "server": server.slug,
        "status": outcome.status,
        "tool_count": outcome.tool_count,
        "error": outcome.error,
    })))
}

async fn find_server(user_id: u64, slug: &str) -> laravel::Result<Option<McpServer>> {
    McpServer::first_where(McpServer::user_id.eq(user_id) & McpServer::slug.eq(slug.trim())).await
}

/// Stores a secret under a credential slug that is free, numbering it when the name is taken.
async fn create_credential(user_id: u64, name: &str, secret: &str) -> laravel::Result<Credential> {
    let base_slug = slugify_credential(name);
    let mut slug = base_slug.clone();
    let mut suffix = 2u32;

    loop {
        let created = create!(Credential {
            user_id,
            name: name.trim(),
            slug: &slug,
            kind: CREDENTIAL_KIND_STATIC_SECRET,
            allowed_hosts: HostAllowlist::default(),
            secret_payload: CredentialPayload::static_secret(secret),
        })
        .await;

        match created {
            Ok(credential) => return Ok(credential),
            Err(err) if db::is_unique_violation(&err) && suffix <= 50 => {
                slug = format!("{base_slug}-{suffix}");
                suffix += 1;
            }
            Err(err) => return Err(err),
        }
    }
}

fn server_slug(name: &str, slug: Option<&str>) -> Result<String, String> {
    let source = slug.map(str::trim).filter(|slug| !slug.is_empty()).unwrap_or(name);
    normalize_server_slug(source)
}

fn is_env_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic() || first == '_')
        && chars.all(|ch| ch.is_ascii_alphanumeric() || ch == '_')
}

fn unknown(kind: &str, name: &str) -> String {
    format!("There is no {kind} `{name}`. Call mcp_manager__get_setup to see what exists.")
}

fn slug_taken(slug: &str) -> String {
    format!("There already is an MCP server with the slug `{slug}`. Pass a different `slug`.")
}
