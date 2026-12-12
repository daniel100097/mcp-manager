export interface AuthUser {
    id: number;
    name: string;
    email: string;
    email_verified_at: string | null;
    gateway_paused: boolean;
    has_password: boolean;
}

export interface SidebarCounts {
    machines: number;
    projects: number;
    mcp_servers: number;
    custom_tools: number;
}

export interface SharedProps {
    name: string;
    status?: string | null;
    auth: {
        user: AuthUser | null;
    };
    counts: SidebarCounts | null;
    [key: string]: unknown;
}

export interface SsoProviderOption {
    id: string;
    label: string;
}

export interface Machine {
    id: number;
    user_id: number;
    name: string;
    slug: string;
    description: string | null;
    allow_project_auto_discovery: boolean;
    is_enabled: boolean;
    last_seen_at: string | null;
    created_at: string;
    updated_at: string;
    tokens_count?: number;
}

export interface Project {
    id: number;
    user_id: number;
    project_key: string;
    name: string;
    path_hint: string | null;
    auto_discovered: boolean;
    first_seen_at: string | null;
    last_seen_at: string | null;
    created_at: string;
    updated_at: string;
}

export interface MachineToken {
    id: number;
    user_id: number;
    machine_id: number;
    name: string;
    token_prefix: string;
    bound_agent_slug: string | null;
    bound_project_id: number | null;
    last_used_at: string | null;
    last_used_ip: string | null;
    expires_at: string | null;
    revoked_at: string | null;
    created_at: string;
    updated_at: string;
    machine?: Machine;
    bound_project?: Project | null;
}

export interface CreatedTokenFlash {
    id: number;
    machine_id: number;
    machine_name: string;
    name: string;
    plaintext: string;
    bound_agent_slug: string | null;
    bound_project_key: string | null;
}

export interface UserIdentity {
    id: number;
    user_id: number;
    provider: string;
    provider_subject: string;
    provider_email: string | null;
    created_at: string;
}

export interface CredentialReference {
    id: number;
    name: string;
    slug: string;
}

export interface Credential {
    id: number;
    name: string;
    slug: string;
    kind: string;
    allowed_hosts: string[];
    oauth_status: string | null;
    oauth_expires_at: string | null;
    last_refreshed_at: string | null;
    referenced_by?: CredentialReference[];
    created_at?: string;
}

export interface AuthInjectionConfig {
    header_name?: string | null;
    scheme?: string | null;
    query_param?: string | null;
    extra_headers?: Record<string, string>;
}

export interface LocalServerConfig {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string | null;
    secret_env?: string | null;
    local_only?: boolean;
}

/** What a user may know about the shared server behind one of their linked servers. */
export interface SharedSource {
    owner_name: string | null;
    endpoint_host: string | null;
    is_available: boolean;
}

/** A server another user offers that the current user has not added yet. */
export interface SharedServerOffer {
    id: number;
    name: string;
    owner_name: string | null;
    endpoint_host: string | null;
    tool_count: number;
}

export interface McpServer {
    id: number;
    user_id?: number;
    name: string;
    slug: string;
    endpoint_url: string;
    transport_mode?: string;
    local_config?: LocalServerConfig | null;
    is_shared?: boolean;
    linked_server_id?: number | null;
    shared_from?: SharedSource | null;
    detected_protocol_version: string | null;
    auth_mode: string;
    credential_id?: number | null;
    auth_injection_config?: AuthInjectionConfig;
    is_enabled: boolean;
    default_new_tools_mode?: string;
    sync_status: string;
    last_synced_at: string | null;
    last_sync_error: string | null;
    timeout_ms?: number;
    tool_count?: number;
    enabled_tool_count?: number;
}

export interface McpTool {
    id: number;
    mcp_server_id: number;
    upstream_name: string;
    exposed_name: string;
    description: string | null;
    input_schema: Record<string, unknown>;
    read_only_hint: boolean;
    is_enabled: boolean;
    is_removed_upstream: boolean;
    last_seen_at: string;
}

export interface ToolExecutionResult {
    tool_name: string;
    server_slug: string | null;
    is_error: boolean;
    duration_ms: number;
    content: unknown;
    structured_content: unknown;
    console_output: string | null;
}

export interface McpAssignment {
    id: number;
    user_id: number;
    mcp_server_id: number | null;
    custom_tool_id: number | null;
    machine_id: number | null;
    project_id: number | null;
    is_enabled: boolean;
    agent_filter_mode: string;
    agent_filter_list: string[];
}

export interface ToolOverride {
    id: number;
    machine_id: number | null;
    project_id: number | null;
    mcp_tool_id: number;
    is_enabled: boolean;
}

export interface CustomToolCredentialBinding {
    id?: number;
    alias: string;
    credential_id: number;
}

export interface CustomToolSummary {
    id: number;
    name: string;
    slug: string;
    exposed_name: string;
    is_enabled: boolean;
}

export interface CustomTool extends CustomToolSummary {
    description: string;
    input_schema: Record<string, unknown>;
    code?: string;
    allowed_hosts: string[];
    timeout_ms: number;
    memory_limit_mb: number;
    upload_fields?: string[];
    credential_count?: number;
    updated_at?: string;
}

export interface EffectiveTool {
    target_kind: string;
    mcp_tool_id: number | null;
    mcp_server_id: number | null;
    custom_tool_id: number | null;
    server_name: string;
    server_slug: string;
    upstream_name: string;
    exposed_name: string;
    description: string | null;
    input_schema: Record<string, unknown>;
    upload_fields: string[];
    source_scope: string;
    is_local: boolean;
}

export interface ActivityLog {
    id: number;
    user_id: number;
    source: string;
    machine_id: number | null;
    machine_name: string | null;
    machine_token_id: number | null;
    project_id: number | null;
    project_key: string | null;
    agent_slug: string | null;
    agent_raw: string | null;
    mcp_method: string;
    target_kind: string | null;
    mcp_server_id: number | null;
    server_slug: string | null;
    custom_tool_id: number | null;
    tool_name: string | null;
    status: string;
    request_summary: Record<string, unknown> | null;
    response_summary: Record<string, unknown> | null;
    console_output: string | null;
    duration_ms: number;
    client_ip: string | null;
    created_at: string;
}

export interface ActivityFlowTarget {
    key: string;
    label: string;
    server_slug: string | null;
    count: number;
}

export interface ActivityFlowBranch {
    key: string;
    label: string;
    filter_value: string | null;
    count: number;
    targets: ActivityFlowTarget[];
}

export interface ActivityFlowData {
    total_actions: number;
    pivot: string;
    branches: ActivityFlowBranch[];
}
