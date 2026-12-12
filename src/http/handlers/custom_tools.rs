use std::collections::{HashMap, HashSet};

use laravel::db;
use laravel::inertia::{self, Page, props};
use laravel::model::{create, update};
use laravel::prelude::*;
use laravel::validation::invalid;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::actions::tool_executions::reject_external_schema_refs;
use crate::models::{
    CREDENTIAL_KIND_STATIC_SECRET, Credential, CustomTool, CustomToolCredential, CustomToolPolicy, HostAllowlist,
    McpAssignment, User, extract_upload_fields, normalize_allowed_hosts, normalize_credential_alias,
    normalize_custom_tool_slug,
};

#[derive(Debug, Deserialize)]
struct CredentialBindingInput {
    pub alias: String,
    pub credential_id: u64,
}

#[derive(Debug, Deserialize)]
struct StoreCustomToolPayload {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub slug: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub input_schema_json: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub allowed_hosts: String,
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: i32,
    #[serde(default = "default_memory_mb")]
    pub memory_limit_mb: i32,
    #[serde(default = "default_true")]
    pub is_enabled: bool,
    #[serde(default)]
    pub credential_bindings: Vec<CredentialBindingInput>,
}

#[derive(Debug, Deserialize)]
struct UpdateCustomToolPayload {
    pub name: Option<String>,
    pub description: Option<String>,
    pub input_schema_json: Option<String>,
    pub code: Option<String>,
    pub allowed_hosts: Option<String>,
    pub timeout_ms: Option<i32>,
    pub memory_limit_mb: Option<i32>,
    pub is_enabled: Option<bool>,
    pub credential_bindings: Option<Vec<CredentialBindingInput>>,
}

fn default_timeout_ms() -> i32 {
    15_000
}

fn default_memory_mb() -> i32 {
    16
}

fn default_true() -> bool {
    true
}

pub async fn index(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let tools = CustomTool::query()
        .filter(CustomTool::user_id.eq(user.id))
        .order_by(CustomTool::created_at.desc())
        .order_by(CustomTool::id.desc())
        .get()
        .await?;

    let bindings = CustomToolCredential::query()
        .filter(CustomToolCredential::user_id.eq(user.id))
        .get()
        .await?;

    let mut binding_counts: HashMap<u64, usize> = HashMap::new();
    for b in bindings {
        *binding_counts.entry(b.custom_tool_id).or_insert(0) += 1;
    }

    let items: Vec<Value> = tools
        .into_iter()
        .map(|tool| {
            let upload_fields = extract_upload_fields(&tool.input_schema);
            let credential_count = binding_counts.get(&tool.id).copied().unwrap_or(0);
            json!({
                "id": tool.id,
                "name": tool.name,
                "slug": tool.slug,
                "exposed_name": tool.exposed_name,
                "description": tool.description,
                "input_schema": tool.input_schema,
                "allowed_hosts": tool.allowed_hosts,
                "timeout_ms": tool.timeout_ms,
                "memory_limit_mb": tool.memory_limit_mb,
                "is_enabled": tool.is_enabled,
                "upload_fields": upload_fields,
                "credential_count": credential_count,
                "updated_at": tool.updated_at,
            })
        })
        .collect();

    Ok(inertia::render("CustomTools/Index", props! { "tools" => items }))
}

pub async fn create(Authenticated(user): Authenticated<User>) -> laravel::Result<Page> {
    let credentials = load_bindable_credentials(user.id).await?;

    Ok(inertia::render(
        "CustomTools/Edit",
        props! {
            "tool" => Value::Null,
            "bindings" => Vec::<Value>::new(),
            "credentials" => credentials,
        },
    ))
}

pub async fn store(Authenticated(user): Authenticated<User>, request: Request) -> laravel::Result<Redirect> {
    // Read raw request bytes so global TrimStrings / ConvertEmptyStringsToNull never alter JS source or JSON Schema.
    let raw = request.content().or_abort(400)?;
    let payload: StoreCustomToolPayload = match serde_json::from_slice(raw) {
        Ok(p) => p,
        Err(err) => invalid!(name => format!("Invalid request payload: {err}")),
    };

    let name = payload.name.trim().to_owned();
    if name.is_empty() || name.chars().count() > 120 {
        invalid!(name => "Name is required and must be at most 120 characters.");
    }

    let slug = match normalize_custom_tool_slug(&payload.slug) {
        Ok(s) => s,
        Err(msg) => invalid!(slug => msg),
    };
    let exposed_name = format!("custom__{slug}");

    let description = payload.description.trim().to_owned();
    if description.is_empty() || description.chars().count() > 1000 {
        invalid!(description => "Description is required and must be at most 1000 characters.");
    }

    if payload.code.trim().is_empty() || payload.code.len() > 65_536 {
        invalid!(code => "JavaScript source code is required and must be at most 64 KB.");
    }

    let input_schema = parse_and_validate_schema(&payload.input_schema_json)?;

    let allowed_hosts = match normalize_allowed_hosts(&[payload.allowed_hosts]) {
        Ok(hosts) => HostAllowlist(hosts),
        Err(msg) => invalid!(allowed_hosts => msg),
    };

    if !(1_000..=30_000).contains(&payload.timeout_ms) {
        invalid!(timeout_ms => "Timeout must be between 1,000 and 30,000 ms.");
    }
    if !(4..=64).contains(&payload.memory_limit_mb) {
        invalid!(memory_limit_mb => "Memory limit must be between 4 and 64 MB.");
    }

    let normalized_bindings =
        validate_credential_bindings(user.id, &payload.credential_bindings, !allowed_hosts.0.is_empty()).await?;

    let created_tool = db::transaction(async |_tx| {
        let tool = create!(CustomTool {
            user_id: user.id,
            name: &name,
            slug: &slug,
            exposed_name: &exposed_name,
            description: &description,
            input_schema: input_schema.clone(),
            code: &payload.code,
            allowed_hosts: allowed_hosts.clone(),
            timeout_ms: payload.timeout_ms,
            memory_limit_mb: payload.memory_limit_mb,
            is_enabled: payload.is_enabled,
        })
        .await?;

        for (alias, cred_id) in &normalized_bindings {
            create!(CustomToolCredential {
                user_id: user.id,
                custom_tool_id: tool.id,
                credential_id: *cred_id,
                alias: alias,
            })
            .await?;
        }

        Ok(tool)
    })
    .await;

    let tool = match created_tool {
        Ok(t) => t,
        Err(err) if db::is_unique_violation(&err) => {
            invalid!(slug => "You already have a custom tool with this slug.");
        }
        Err(err) => return Err(err),
    };

    inertia::flash("toast", format!("Custom tool \"{}\" created.", tool.name))?;
    Ok(redirect!(edit, &tool))
}

pub async fn edit(Authenticated(user): Authenticated<User>, custom_tool: CustomTool) -> laravel::Result<Page> {
    user.authorize(CustomToolPolicy::view, &custom_tool).await?;

    let bindings = CustomToolCredential::query()
        .filter(CustomToolCredential::user_id.eq(user.id) & CustomToolCredential::custom_tool_id.eq(custom_tool.id))
        .order_by(CustomToolCredential::alias.asc())
        .get()
        .await?;

    let binding_rows: Vec<Value> = bindings
        .into_iter()
        .map(|b| {
            json!({
                "id": b.id,
                "alias": b.alias,
                "credential_id": b.credential_id,
            })
        })
        .collect();

    let credentials = load_bindable_credentials(user.id).await?;
    let upload_fields = extract_upload_fields(&custom_tool.input_schema);

    Ok(inertia::render(
        "CustomTools/Edit",
        props! {
            "tool" => json!({
                "id": custom_tool.id,
                "name": custom_tool.name,
                "slug": custom_tool.slug,
                "exposed_name": custom_tool.exposed_name,
                "description": custom_tool.description,
                "input_schema": custom_tool.input_schema,
                "code": custom_tool.code,
                "allowed_hosts": custom_tool.allowed_hosts,
                "timeout_ms": custom_tool.timeout_ms,
                "memory_limit_mb": custom_tool.memory_limit_mb,
                "is_enabled": custom_tool.is_enabled,
                "upload_fields": upload_fields,
                "updated_at": custom_tool.updated_at,
            }),
            "bindings" => binding_rows,
            "credentials" => credentials,
        },
    ))
}

pub async fn update(
    Authenticated(user): Authenticated<User>,
    mut custom_tool: CustomTool,
    request: Request,
) -> laravel::Result<Redirect> {
    user.authorize(CustomToolPolicy::update, &custom_tool).await?;

    let raw = request.content().or_abort(400)?;
    let payload: UpdateCustomToolPayload = match serde_json::from_slice(raw) {
        Ok(p) => p,
        Err(err) => invalid!(name => format!("Invalid request payload: {err}")),
    };

    let name = match payload.name {
        Some(raw_name) => {
            let trimmed = raw_name.trim().to_owned();
            if trimmed.is_empty() || trimmed.chars().count() > 120 {
                invalid!(name => "Name is required and must be at most 120 characters.");
            }
            trimmed
        }
        None => custom_tool.name.clone(),
    };

    let description = match payload.description {
        Some(raw_desc) => {
            let trimmed = raw_desc.trim().to_owned();
            if trimmed.is_empty() || trimmed.chars().count() > 1000 {
                invalid!(description => "Description is required and must be at most 1000 characters.");
            }
            trimmed
        }
        None => custom_tool.description.clone(),
    };

    let input_schema = match payload.input_schema_json {
        Some(raw_schema) => parse_and_validate_schema(&raw_schema)?,
        None => custom_tool.input_schema.clone(),
    };

    let code = match payload.code {
        Some(code) => {
            if code.trim().is_empty() || code.len() > 65_536 {
                invalid!(code => "JavaScript source code is required and must be at most 64 KB.");
            }
            code
        }
        None => custom_tool.code.clone(),
    };

    let allowed_hosts = match payload.allowed_hosts {
        Some(raw_hosts) => match normalize_allowed_hosts(&[raw_hosts]) {
            Ok(hosts) => HostAllowlist(hosts),
            Err(msg) => invalid!(allowed_hosts => msg),
        },
        None => custom_tool.allowed_hosts.clone(),
    };

    let timeout_ms = payload.timeout_ms.unwrap_or(custom_tool.timeout_ms);
    if !(1_000..=30_000).contains(&timeout_ms) {
        invalid!(timeout_ms => "Timeout must be between 1,000 and 30,000 ms.");
    }

    let memory_limit_mb = payload.memory_limit_mb.unwrap_or(custom_tool.memory_limit_mb);
    if !(4..=64).contains(&memory_limit_mb) {
        invalid!(memory_limit_mb => "Memory limit must be between 4 and 64 MB.");
    }

    let is_enabled = payload.is_enabled.unwrap_or(custom_tool.is_enabled);

    let replacement_bindings = match payload.credential_bindings {
        Some(bindings) => Some(validate_credential_bindings(user.id, &bindings, !allowed_hosts.0.is_empty()).await?),
        None => {
            // If allowed_hosts was cleared while existing bindings remain, refuse!
            if allowed_hosts.0.is_empty() {
                let has_existing = CustomToolCredential::query()
                    .filter(
                        CustomToolCredential::user_id.eq(user.id)
                            & CustomToolCredential::custom_tool_id.eq(custom_tool.id),
                    )
                    .exists()
                    .await?;
                if has_existing {
                    invalid!(allowed_hosts => "Allowed hosts cannot be empty while credentials are bound.");
                }
            }
            None
        }
    };

    let tool_id = custom_tool.id;
    db::transaction(async |_tx| {
        update!(custom_tool {
            name: &name,
            description: &description,
            input_schema: input_schema.clone(),
            code: &code,
            allowed_hosts: allowed_hosts.clone(),
            timeout_ms: timeout_ms,
            memory_limit_mb: memory_limit_mb,
            is_enabled: is_enabled,
        })
        .await?;

        if let Some(new_bindings) = replacement_bindings {
            let existing = CustomToolCredential::query()
                .filter(CustomToolCredential::user_id.eq(user.id) & CustomToolCredential::custom_tool_id.eq(tool_id))
                .get()
                .await?;
            for row in existing {
                row.delete().await?;
            }
            for (alias, cred_id) in new_bindings {
                create!(CustomToolCredential {
                    user_id: user.id,
                    custom_tool_id: tool_id,
                    credential_id: cred_id,
                    alias: &alias,
                })
                .await?;
            }
        }

        Ok(())
    })
    .await?;

    inertia::flash("toast", "Custom tool updated.")?;
    Ok(Redirect::back())
}

pub async fn destroy(Authenticated(user): Authenticated<User>, custom_tool: CustomTool) -> laravel::Result<Redirect> {
    user.authorize(CustomToolPolicy::delete, &custom_tool).await?;

    let name = custom_tool.name.clone();
    let tool_id = custom_tool.id;
    let user_id = user.id;

    db::transaction(async |_tx| {
        let assignments = McpAssignment::query()
            .filter(McpAssignment::user_id.eq(user_id) & McpAssignment::custom_tool_id.eq(tool_id))
            .get()
            .await?;
        for assignment in assignments {
            assignment.delete().await?;
        }
        custom_tool.delete().await?;
        Ok(())
    })
    .await?;

    inertia::flash("toast", format!("Custom tool \"{name}\" deleted."))?;
    Ok(redirect!(index))
}

fn parse_and_validate_schema(raw: &str) -> laravel::Result<Value> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(json!({ "type": "object", "properties": {} }));
    }
    let parsed: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => invalid!(input_schema_json => format!("Invalid JSON Schema: {err}")),
    };
    if !parsed.is_object() {
        invalid!(input_schema_json => "Input schema must be a JSON object.");
    }
    if let Err(msg) = reject_external_schema_refs(&parsed) {
        invalid!(input_schema_json => msg);
    }
    if let Err(err) = jsonschema::validator_for(&parsed) {
        invalid!(input_schema_json => format!("Invalid JSON Schema definition: {err}"));
    }
    Ok(parsed)
}

async fn validate_credential_bindings(
    user_id: u64,
    bindings: &[CredentialBindingInput],
    has_tool_allowed_hosts: bool,
) -> laravel::Result<Vec<(String, u64)>> {
    if bindings.is_empty() {
        return Ok(Vec::new());
    }
    if !has_tool_allowed_hosts {
        invalid!(allowed_hosts => "Configure at least one allowed host when binding credentials to a custom tool.");
    }

    let mut seen_aliases = HashSet::new();
    let mut result = Vec::with_capacity(bindings.len());

    for item in bindings {
        let alias = match normalize_credential_alias(&item.alias) {
            Ok(a) => a,
            Err(msg) => invalid!(credential_bindings => msg),
        };
        if !seen_aliases.insert(alias.clone()) {
            invalid!(credential_bindings => format!("Duplicate credential alias `{alias}`."));
        }

        let Some(cred) =
            Credential::first_where(Credential::id.eq(item.credential_id) & Credential::user_id.eq(user_id)).await?
        else {
            invalid!(credential_bindings => format!("Credential for alias `{alias}` was not found."));
        };

        if cred.kind != CREDENTIAL_KIND_STATIC_SECRET {
            invalid!(credential_bindings => format!("Credential `{}` is an OAuth credential; only static credentials can be bound to custom tools.", cred.name));
        }

        if cred.allowed_hosts.0.is_empty() {
            invalid!(credential_bindings => format!("Credential `{}` must define Allowed Hosts before it can be bound to a custom tool.", cred.name));
        }

        result.push((alias, cred.id));
    }

    Ok(result)
}

async fn load_bindable_credentials(user_id: u64) -> laravel::Result<Vec<Value>> {
    let creds = Credential::query()
        .filter(Credential::user_id.eq(user_id) & Credential::kind.eq(CREDENTIAL_KIND_STATIC_SECRET))
        .order_by(Credential::name.asc())
        .get()
        .await?;

    Ok(creds
        .into_iter()
        .map(|c| {
            json!({
                "id": c.id,
                "name": c.name,
                "slug": c.slug,
                "allowed_hosts": c.allowed_hosts,
            })
        })
        .collect())
}
