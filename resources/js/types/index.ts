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
