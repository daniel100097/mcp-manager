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
    kind: 'static_secret' | 'oauth2' | string;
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

export interface McpServer {
    id: number;
    user_id?: number;
    name: string;
    slug: string;
    endpoint_url: string;
    transport_mode?: string;
    detected_protocol_version: string | null;
    auth_mode: 'none' | 'bearer_token' | 'custom_header' | 'query_param' | 'oauth2' | string;
    credential_id?: number | null;
    auth_injection_config?: AuthInjectionConfig;
    is_enabled: boolean;
    default_new_tools_mode?: string;
    sync_status: 'pending' | 'ok' | 'auth_required' | 'error' | string;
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
    structured_content: unknown | null;
    console_output: string | null;
}
