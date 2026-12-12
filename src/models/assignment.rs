use laravel::auth::{Access, policy};
use laravel::model::{BelongsTo, model};
use laravel::time::Timestamp;

use crate::models::{CustomTool, Machine, McpServer, Project, User};

/// Makes an MCP server or custom tool available on a machine, or on a project across machines.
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
