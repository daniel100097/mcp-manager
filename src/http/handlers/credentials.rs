use std::collections::HashMap;

use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde_json::json;

use crate::models::{
    CREDENTIAL_KIND_STATIC_SECRET, Credential, CredentialPayload, CredentialPolicy, CustomTool, CustomToolCredential,
    HostAllowlist, McpServer, User, normalize_allowed_hosts, slugify_credential,
};
use crate::services::upstream_mcp;

#[laravel::input]
#[validate(authenticated)]
pub struct StoreCredentialInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[validate(required, max_length(8192))]
    pub secret_value: String,
    #[serde(default)]
    pub allowed_hosts: String,
}

#[laravel::input]
#[validate(authenticated)]
pub struct UpdateCredentialInput {
    #[validate(required, max_length(120))]
    pub name: String,
    #[serde(default)]
    #[validate(max_length(8192))]
    pub secret_value: Option<String>,
    #[serde(default)]
    #[validate(max_length(4096))]
    pub allowed_hosts: String,
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let credentials = Credential::query()
        .filter(Credential::user_id.eq(user.id))
        .order_by(Credential::created_at.desc())
        .order_by(Credential::id.desc())
        .get()
        .await?;

    let servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id))
        .order_by(McpServer::name.asc())
        .get()
        .await?;

    let mut server_refs: HashMap<u64, Vec<serde_json::Value>> = HashMap::new();
    for server in servers {
        if let Some(cred_id) = server.credential_id {
            server_refs.entry(cred_id).or_default().push(json!({
                "id": server.id,
                "name": server.name,
                "slug": server.slug,
                "kind": "mcp_server",
            }));
        }
    }

    let custom_tools = CustomTool::query()
        .filter(CustomTool::user_id.eq(user.id))
        .get()
        .await?;
    let custom_tool_map: HashMap<u64, CustomTool> = custom_tools.into_iter().map(|t| (t.id, t)).collect();
    let custom_bindings = CustomToolCredential::query()
        .filter(CustomToolCredential::user_id.eq(user.id))
        .get()
        .await?;
    for binding in custom_bindings {
        if let Some(tool) = custom_tool_map.get(&binding.custom_tool_id) {
            server_refs.entry(binding.credential_id).or_default().push(json!({
                "id": tool.id,
                "name": format!("{} (custom)", tool.name),
                "slug": tool.exposed_name,
                "kind": "custom_tool",
            }));
        }
    }

    let items: Vec<serde_json::Value> = credentials
        .into_iter()
        .map(|cred| {
            let referenced_by = server_refs.remove(&cred.id).unwrap_or_default();
            json!({
                "id": cred.id,
                "name": cred.name,
                "slug": cred.slug,
                "kind": cred.kind,
                "allowed_hosts": cred.allowed_hosts,
                "oauth_status": cred.oauth_status,
                "oauth_expires_at": cred.oauth_expires_at,
                "last_refreshed_at": cred.last_refreshed_at,
                "referenced_by": referenced_by,
                "created_at": cred.created_at,
            })
        })
        .collect();

    Ok(inertia::render(
        "Credentials/Index",
        props! {
            "credentials" => items,
        },
    ))
}

pub async fn store(
    Authenticated(user): Authenticated<User>,
    Valid(input): Valid<StoreCredentialInput>,
) -> laravel::Result<Redirect> {
    let allowed_hosts = match normalize_allowed_hosts(&[input.allowed_hosts]) {
        Ok(hosts) => HostAllowlist(hosts),
        Err(msg) => invalid!(allowed_hosts => msg),
    };

    let base_slug = slugify_credential(&input.name);
    let mut slug = base_slug.clone();
    let mut suffix = 2u32;

    loop {
        let created = create!(Credential {
            user_id: user.id,
            name: &input.name,
            slug: &slug,
            kind: CREDENTIAL_KIND_STATIC_SECRET,
            allowed_hosts: allowed_hosts.clone(),
            secret_payload: CredentialPayload::static_secret(input.secret_value.clone()),
        })
        .await;

        match created {
            Ok(_) => break,
            Err(err) if db::is_unique_violation(&err) && suffix <= 50 => {
                slug = format!("{base_slug}-{suffix}");
                suffix += 1;
            }
            Err(err) => return Err(err),
        }
    }

    inertia::flash("toast", "Credential saved.")?;
    Ok(Redirect::back())
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut credential: Credential,
    Valid(input): Valid<UpdateCredentialInput>,
) -> laravel::Result<Redirect> {
    user.authorize(CredentialPolicy::update, &credential).await?;

    let allowed_hosts = match normalize_allowed_hosts(&[input.allowed_hosts]) {
        Ok(hosts) => HostAllowlist(hosts),
        Err(msg) => invalid!(allowed_hosts => msg),
    };

    if allowed_hosts.0.is_empty() {
        let is_bound_to_custom_tool = CustomToolCredential::query()
            .filter(CustomToolCredential::user_id.eq(user.id) & CustomToolCredential::credential_id.eq(credential.id))
            .exists()
            .await?;
        if is_bound_to_custom_tool {
            invalid!(allowed_hosts => "Allowed hosts cannot be cleared while this credential is bound to a custom tool.");
        }
    }

    if let Some(new_secret) = input.secret_value.as_deref().filter(|s| !s.is_empty()) {
        if credential.kind != CREDENTIAL_KIND_STATIC_SECRET {
            invalid!(secret_value => "OAuth credentials cannot be overwritten with a static secret.");
        }
        update!(credential {
            name: &input.name,
            allowed_hosts: allowed_hosts,
            secret_payload: CredentialPayload::static_secret(new_secret.to_owned()),
        })
        .await?;
    } else {
        update!(credential {
            name: &input.name,
            allowed_hosts: allowed_hosts,
        })
        .await?;
    }

    upstream_mcp::session_pool()
        .evict_servers_using_credential(credential.id)
        .await?;

    inertia::flash("toast", "Credential updated.")?;
    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, credential: Credential) -> laravel::Result<Redirect> {
    user.authorize(CredentialPolicy::delete, &credential).await?;

    let referencing_servers = McpServer::query()
        .filter(McpServer::user_id.eq(user.id) & McpServer::credential_id.eq(credential.id))
        .order_by(McpServer::name.asc())
        .get()
        .await?;

    if !referencing_servers.is_empty() {
        let names: Vec<&str> = referencing_servers.iter().map(|s| s.name.as_str()).collect();
        invalid!(
            credential => format!(
                "Cannot delete credential while it is used by MCP server(s): {}.",
                names.join(", ")
            )
        );
    }

    let custom_bindings = CustomToolCredential::query()
        .filter(CustomToolCredential::user_id.eq(user.id) & CustomToolCredential::credential_id.eq(credential.id))
        .get()
        .await?;
    if !custom_bindings.is_empty() {
        let mut tool_names = Vec::new();
        for binding in custom_bindings {
            if let Some(tool) =
                CustomTool::first_where(CustomTool::id.eq(binding.custom_tool_id) & CustomTool::user_id.eq(user.id))
                    .await?
            {
                tool_names.push(tool.name);
            }
        }
        tool_names.sort();
        tool_names.dedup();
        invalid!(
            credential => format!(
                "Cannot delete credential while it is bound to custom tool(s): {}.",
                tool_names.join(", ")
            )
        );
    }

    credential.delete().await?;
    inertia::flash("toast", "Credential deleted.")?;
    Ok(Redirect::back())
}
