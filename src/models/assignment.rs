use laravel::auth::{Access, policy};
use laravel::db;
use laravel::model::{BelongsTo, model};
use laravel::time::Timestamp;
use serde::{Deserialize, Serialize};

use crate::models::{CustomTool, Machine, McpServer, McpTool, Project, User, normalize_agent_slug};

pub const AGENT_FILTER_ALL: &str = "all";
pub const AGENT_FILTER_ALLOW_ONLY: &str = "allow_only";
pub const AGENT_FILTER_DENY_ONLY: &str = "deny_only";

#[derive(Clone, Debug, Default, Serialize, Deserialize, db::Json)]
#[serde(transparent)]
pub struct AgentSlugList(pub Vec<String>);

impl std::ops::Deref for AgentSlugList {
    type Target = [String];

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

#[model]
pub struct McpAssignment {
    pub id: u64,
    pub user_id: u64,
    pub mcp_server_id: Option<u64>,
    pub custom_tool_id: Option<u64>,
    pub machine_id: Option<u64>,
    pub project_id: Option<u64>,
    #[default]
    pub is_enabled: bool,
    #[default]
    pub agent_filter_mode: String,
    pub agent_filter_list: AgentSlugList,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub mcp_server: BelongsTo<Option<McpServer>>,
    #[belongs_to]
    pub custom_tool: BelongsTo<Option<CustomTool>>,
    #[belongs_to]
    pub machine: BelongsTo<Option<Machine>>,
    #[belongs_to]
    pub project: BelongsTo<Option<Project>>,
}

impl McpAssignment {
    pub fn allows_agent(&self, agent_slug: &str) -> bool {
        match self.agent_filter_mode.as_str() {
            AGENT_FILTER_ALLOW_ONLY => self.agent_filter_list.iter().any(|s| s == agent_slug),
            AGENT_FILTER_DENY_ONLY => !self.agent_filter_list.iter().any(|s| s == agent_slug),
            _ => true,
        }
    }
}

pub struct McpAssignmentPolicy;

#[policy]
impl McpAssignmentPolicy {
    pub fn view(user: &User, assignment: &McpAssignment) -> Access {
        if user.id == assignment.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn update(user: &User, assignment: &McpAssignment) -> Access {
        Self::view(user, assignment)
    }

    pub fn delete(user: &User, assignment: &McpAssignment) -> Access {
        Self::view(user, assignment)
    }
}

#[model]
pub struct ToolOverride {
    pub id: u64,
    pub user_id: u64,
    pub machine_id: Option<u64>,
    pub project_id: Option<u64>,
    pub mcp_tool_id: u64,
    pub is_enabled: bool,
    pub created_at: Timestamp,
    pub updated_at: Timestamp,

    #[belongs_to]
    pub user: BelongsTo<User>,
    #[belongs_to]
    pub machine: BelongsTo<Option<Machine>>,
    #[belongs_to]
    pub project: BelongsTo<Option<Project>>,
    #[belongs_to]
    pub mcp_tool: BelongsTo<McpTool>,
}

pub struct ToolOverridePolicy;

#[policy]
impl ToolOverridePolicy {
    pub fn view(user: &User, row: &ToolOverride) -> Access {
        if user.id == row.user_id {
            Access::allow()
        } else {
            Access::deny_as_not_found()
        }
    }

    pub fn delete(user: &User, row: &ToolOverride) -> Access {
        Self::view(user, row)
    }
}

pub fn is_valid_agent_filter_mode(mode: &str) -> bool {
    matches!(
        mode,
        AGENT_FILTER_ALL | AGENT_FILTER_ALLOW_ONLY | AGENT_FILTER_DENY_ONLY
    )
}

pub fn normalize_agent_filter_list(entries: &[String]) -> Result<AgentSlugList, String> {
    let mut out = Vec::new();
    for entry in entries {
        for part in entry.split([',', '\n']) {
            let trimmed = part.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Some(slug) = normalize_agent_slug(trimmed) else {
                return Err(format!("Invalid agent slug `{trimmed}`."));
            };
            if !out.contains(&slug) {
                out.push(slug);
            }
        }
    }
    Ok(AgentSlugList(out))
}
