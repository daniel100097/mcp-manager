import type { Prompt, Resource, ResourceTemplateType } from "@modelcontextprotocol/client";
import { sql } from "drizzle-orm";
import { check, foreignKey, index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

const id = () => integer().primaryKey({ autoIncrement: true });
const timestamp = () => integer({ mode: "timestamp_ms" });
const createdAt = () =>
    timestamp()
        .notNull()
        .$defaultFn(() => new Date());
const updatedAt = () =>
    timestamp()
        .notNull()
        .$defaultFn(() => new Date())
        .$onUpdateFn(() => new Date());
const userId = () =>
    integer()
        .notNull()
        .references(() => users.id, { onDelete: "cascade" });

/** Committed with the imported data so a restart never replays the Rust database. */
export const rustImports = sqliteTable("rust_imports", {
    id: integer().primaryKey(),
    completedAt: timestamp().notNull(),
});

export const users = sqliteTable("users", {
    id: id(),
    name: text().notNull(),
    email: text().notNull().unique(),
    emailVerifiedAt: timestamp(),
    emailVerified: integer({ mode: "boolean" }).generatedAlwaysAs(sql`email_verified_at IS NOT NULL`),
    image: text(),
    disabledAt: timestamp(),
    gatewayPaused: integer({ mode: "boolean" }).notNull().default(false),
    /** Whether agents get the built-in tools that change this account's setup. */
    agentManagementEnabled: integer({ mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
});

export const userIdentities = sqliteTable(
    "user_identities",
    {
        id: id(),
        userId: userId(),
        provider: text().notNull(),
        providerSubject: text().notNull(),
        providerEmail: text(),
        password: text(),
        accessToken: text(),
        refreshToken: text(),
        idToken: text(),
        accessTokenExpiresAt: timestamp(),
        refreshTokenExpiresAt: timestamp(),
        scope: text(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [uniqueIndex("user_identities_provider_subject").on(t.provider, t.providerSubject), index("user_identities_user").on(t.userId)],
);

export const sessions = sqliteTable(
    "auth_sessions",
    {
        id: id(),
        token: text().notNull().unique(),
        userId: userId(),
        expiresAt: timestamp().notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
        ipAddress: text(),
        userAgent: text(),
    },
    (t) => [index("auth_sessions_user").on(t.userId)],
);

export const verifications = sqliteTable(
    "auth_verifications",
    {
        id: id(),
        identifier: text().notNull(),
        value: text().notNull(),
        expiresAt: timestamp().notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [index("auth_verifications_identifier").on(t.identifier)],
);

export const machines = sqliteTable(
    "machines",
    {
        id: id(),
        userId: userId(),
        name: text().notNull(),
        slug: text().notNull(),
        description: text(),
        allowProjectAutoDiscovery: integer({ mode: "boolean" }).notNull().default(true),
        isEnabled: integer({ mode: "boolean" }).notNull().default(true),
        lastSeenAt: timestamp(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [uniqueIndex("machines_id_user").on(t.id, t.userId), uniqueIndex("machines_user_slug").on(t.userId, t.slug)],
);

/** A code base an agent works on, on one machine. It gets everything added to that machine. */
export const projects = sqliteTable(
    "projects",
    {
        id: id(),
        userId: userId(),
        machineId: integer().notNull(),
        projectKey: text().notNull(),
        name: text().notNull(),
        pathHint: text(),
        autoDiscovered: integer({ mode: "boolean" }).notNull().default(false),
        firstSeenAt: timestamp(),
        lastSeenAt: timestamp(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        uniqueIndex("projects_id_user").on(t.id, t.userId),
        uniqueIndex("projects_machine_key").on(t.machineId, t.projectKey),
        index("projects_user").on(t.userId),
        foreignKey({ columns: [t.machineId, t.userId], foreignColumns: [machines.id, machines.userId] }).onDelete("cascade"),
    ],
);

export const machineTokens = sqliteTable(
    "machine_tokens",
    {
        id: id(),
        userId: userId(),
        machineId: integer().notNull(),
        name: text().notNull(),
        tokenPrefix: text().notNull(),
        tokenHash: text().notNull().unique(),
        /** The full token, encrypted, so its owner can show it again. Erased on revoke. */
        secret: text(),
        boundAgentSlug: text(),
        boundProjectId: integer(),
        lastUsedAt: timestamp(),
        lastUsedIp: text(),
        expiresAt: timestamp(),
        revokedAt: timestamp(),
        rotatedAt: timestamp(),
        bridgeVersion: text(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        index("machine_tokens_user").on(t.userId),
        index("machine_tokens_machine").on(t.machineId),
        foreignKey({ columns: [t.machineId, t.userId], foreignColumns: [machines.id, machines.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.boundProjectId, t.userId], foreignColumns: [projects.id, projects.userId] }),
    ],
);

export type CredentialKind = "static_secret" | "oauth2";
export type OAuthStatus = "disconnected" | "connected" | "expired" | "error";

export const credentials = sqliteTable(
    "credentials",
    {
        id: id(),
        userId: userId(),
        name: text().notNull(),
        slug: text().notNull(),
        kind: text().$type<CredentialKind>().notNull(),
        /** Hosts the secret may be sent to. Empty allows any host. */
        allowedHosts: text({ mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
        /** Encrypted JSON `CredentialPayload` (see `crypto.ts`). */
        secretPayload: text().notNull(),
        oauthStatus: text().$type<OAuthStatus>(),
        oauthExpiresAt: timestamp(),
        lastRefreshedAt: timestamp(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [uniqueIndex("credentials_id_user").on(t.id, t.userId), uniqueIndex("credentials_user_slug").on(t.userId, t.slug)],
);

export type TransportMode = "streamable_http" | "local_stdio";
export type AuthMode = "none" | "bearer_token" | "custom_header" | "query_param" | "oauth2";
export type NewToolsMode = "enable_all" | "read_only_hint_only" | "disable_all";
export type SyncStatus = "pending" | "ok" | "auth_required" | "error";
/** Not offered to others, callable by others with the owner's credentials, or copyable as a template. */
export type ShareMode = "off" | "with_credentials" | "template";

export interface AuthInjectionConfig {
    headerName?: string;
    /** Auth scheme prefix without trailing whitespace, e.g. `Bearer` or `Token`. */
    scheme?: string;
    queryParam?: string;
    extraHeaders?: Record<string, string>;
}

export interface OAuthServerConfig {
    authorizationEndpoint?: string;
    tokenEndpoint?: string;
    registrationEndpoint?: string;
    issuer?: string;
    clientId?: string;
    scopes?: string[];
    resource?: string;
    useClientMetadataDoc?: boolean;
}

/** How `mcp-manager-bridge` launches a server that only exists on the developer's machine. */
export interface LocalServerConfig {
    command: string;
    args: string[];
    env?: Record<string, string>;
    cwd?: string;
    /** Environment variable that receives the attached credential's secret. */
    secretEnv?: string;
    /** The bridge passes this server's tools straight to the agent and reports neither tools nor calls. */
    localOnly?: boolean;
}

export const mcpServers = sqliteTable(
    "mcp_servers",
    {
        id: id(),
        userId: userId(),
        name: text().notNull(),
        slug: text().notNull(),
        /** Put in front of this server's tool names as `<prefix>__<tool>`. Empty for no prefix. */
        toolPrefix: text().notNull().default(""),
        endpointUrl: text().notNull().default(""),
        transportMode: text().$type<TransportMode>().notNull().default("streamable_http"),
        detectedProtocolVersion: text(),
        authMode: text().$type<AuthMode>().notNull().default("none"),
        credentialId: integer(),
        authInjectionConfig: text({ mode: "json" }).$type<AuthInjectionConfig>().notNull().default(sql`'{}'`),
        oauthConfig: text({ mode: "json" }).$type<OAuthServerConfig>(),
        /** Encrypted. */
        oauthClientSecret: text(),
        localConfig: text({ mode: "json" }).$type<LocalServerConfig>(),
        shareMode: text().$type<ShareMode>().notNull().default("off"),
        /** Set on a linked server: the shared server of another user whose endpoint and credentials serve it. */
        linkedServerId: integer(),
        isEnabled: integer({ mode: "boolean" }).notNull().default(true),
        agentHint: text(),
        holdChanges: integer({ mode: "boolean" }).notNull().default(false),
        offerPrompts: integer({ mode: "boolean" }).notNull().default(false),
        offerResources: integer({ mode: "boolean" }).notNull().default(false),
        defaultNewToolsMode: text().$type<NewToolsMode>().notNull().default("enable_all"),
        syncStatus: text().$type<SyncStatus>().notNull().default("pending"),
        lastSyncedAt: timestamp(),
        lastSyncError: text(),
        timeoutMs: integer().notNull().default(30_000),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        uniqueIndex("mcp_servers_id_user").on(t.id, t.userId),
        uniqueIndex("mcp_servers_user_slug").on(t.userId, t.slug),
        uniqueIndex("mcp_servers_user_linked").on(t.userId, t.linkedServerId),
        foreignKey({ columns: [t.credentialId, t.userId], foreignColumns: [credentials.id, credentials.userId] }),
        foreignKey({ columns: [t.linkedServerId], foreignColumns: [t.id] }).onDelete("cascade"),
    ],
);

/** Metadata advertised during sync. Resource bodies and prompt messages are never cached here. */
export const mcpCatalogs = sqliteTable(
    "mcp_catalogs",
    {
        mcpServerId: integer().primaryKey(),
        userId: userId(),
        prompts: text({ mode: "json" }).$type<Prompt[]>().notNull(),
        resources: text({ mode: "json" }).$type<Resource[]>().notNull(),
        templates: text({ mode: "json" }).$type<ResourceTemplateType[]>().notNull(),
    },
    (t) => [foreignKey({ columns: [t.mcpServerId, t.userId], foreignColumns: [mcpServers.id, mcpServers.userId] }).onDelete("cascade")],
);

export type CatalogEntries = Pick<typeof mcpCatalogs.$inferSelect, "prompts" | "resources" | "templates">;

/** A tool definition as its MCP server lists it. */
export interface RawToolDefinition {
    name: string;
    description?: string;
    inputSchema?: Record<string, unknown>;
    annotations?: { readOnlyHint?: boolean; [key: string]: unknown };
    [key: string]: unknown;
}

export const mcpTools = sqliteTable(
    "mcp_tools",
    {
        id: id(),
        userId: userId(),
        mcpServerId: integer().notNull(),
        upstreamName: text().notNull(),
        exposedName: text().notNull(),
        rawDefinition: text({ mode: "json" }).$type<RawToolDefinition>().notNull(),
        previousDefinition: text({ mode: "json" }).$type<RawToolDefinition>(),
        pendingDefinition: text({ mode: "json" }).$type<RawToolDefinition>(),
        definitionChangedAt: timestamp(),
        isEnabled: integer({ mode: "boolean" }).notNull().default(true),
        isRemovedUpstream: integer({ mode: "boolean" }).notNull().default(false),
        lastSeenAt: timestamp().notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        uniqueIndex("mcp_tools_id_user").on(t.id, t.userId),
        uniqueIndex("mcp_tools_server_upstream").on(t.mcpServerId, t.upstreamName),
        uniqueIndex("mcp_tools_user_exposed").on(t.userId, t.exposedName),
        foreignKey({ columns: [t.mcpServerId, t.userId], foreignColumns: [mcpServers.id, mcpServers.userId] }).onDelete("cascade"),
    ],
);

/** Names and switches belong to the account. Each machine reports the definitions available there. */
export const localToolDefinitions = sqliteTable(
    "local_tool_definitions",
    {
        userId: userId(),
        machineId: integer().notNull(),
        mcpToolId: integer().notNull(),
        rawDefinition: text("definition", { mode: "json" }).$type<RawToolDefinition>().notNull(),
        previousDefinition: text({ mode: "json" }).$type<RawToolDefinition>(),
        pendingDefinition: text({ mode: "json" }).$type<RawToolDefinition>(),
        definitionChangedAt: timestamp(),
        isAvailable: integer({ mode: "boolean" }).notNull().default(true),
    },
    (t) => [
        uniqueIndex("local_tool_machine").on(t.mcpToolId, t.machineId),
        index("local_machine_tools").on(t.machineId),
        foreignKey({ columns: [t.machineId, t.userId], foreignColumns: [machines.id, machines.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.mcpToolId, t.userId], foreignColumns: [mcpTools.id, mcpTools.userId] }).onDelete("cascade"),
    ],
);

export const customTools = sqliteTable(
    "custom_tools",
    {
        id: id(),
        userId: userId(),
        name: text().notNull(),
        slug: text().notNull(),
        /** Put in front of the tool's name as `<prefix>__<slug>`. Empty for no prefix. */
        toolPrefix: text().notNull().default(""),
        exposedName: text().notNull(),
        description: text().notNull(),
        inputSchema: text({ mode: "json" }).$type<Record<string, unknown>>().notNull(),
        code: text().notNull(),
        allowedHosts: text({ mode: "json" }).$type<string[]>().notNull().default(sql`'[]'`),
        timeoutMs: integer().notNull().default(15_000),
        memoryLimitMb: integer().notNull().default(16),
        isEnabled: integer({ mode: "boolean" }).notNull().default(true),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        uniqueIndex("custom_tools_id_user").on(t.id, t.userId),
        uniqueIndex("custom_tools_user_slug").on(t.userId, t.slug),
        uniqueIndex("custom_tools_user_exposed").on(t.userId, t.exposedName),
    ],
);

export const customToolCredentials = sqliteTable(
    "custom_tool_credentials",
    {
        id: id(),
        userId: userId(),
        customToolId: integer().notNull(),
        credentialId: integer().notNull(),
        alias: text().notNull(),
        createdAt: createdAt(),
    },
    (t) => [
        uniqueIndex("custom_tool_credentials_tool_alias").on(t.customToolId, t.alias),
        foreignKey({ columns: [t.customToolId, t.userId], foreignColumns: [customTools.id, customTools.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.credentialId, t.userId], foreignColumns: [credentials.id, credentials.userId] }).onDelete("cascade"),
    ],
);

/** Makes an MCP server or custom tool available on a machine, in every project there, or in one project. */
export const mcpAssignments = sqliteTable(
    "mcp_assignments",
    {
        id: id(),
        userId: userId(),
        mcpServerId: integer(),
        customToolId: integer(),
        machineId: integer(),
        projectId: integer(),
        /** When temporary access ends. Null keeps it until someone removes it. */
        expiresAt: timestamp(),
        createdAt: createdAt(),
    },
    (t) => [
        check("mcp_assignments_target_xor", sql`(${t.mcpServerId} IS NULL) != (${t.customToolId} IS NULL)`),
        check("mcp_assignments_scope_xor", sql`(${t.machineId} IS NULL) != (${t.projectId} IS NULL)`),
        uniqueIndex("mcp_assignments_machine_server").on(t.machineId, t.mcpServerId),
        uniqueIndex("mcp_assignments_machine_custom").on(t.machineId, t.customToolId),
        uniqueIndex("mcp_assignments_project_server").on(t.projectId, t.mcpServerId),
        uniqueIndex("mcp_assignments_project_custom").on(t.projectId, t.customToolId),
        index("mcp_assignments_user").on(t.userId),
        foreignKey({ columns: [t.mcpServerId, t.userId], foreignColumns: [mcpServers.id, mcpServers.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.customToolId, t.userId], foreignColumns: [customTools.id, customTools.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.machineId, t.userId], foreignColumns: [machines.id, machines.userId] }).onDelete("cascade"),
        foreignKey({ columns: [t.projectId, t.userId], foreignColumns: [projects.id, projects.userId] }).onDelete("cascade"),
    ],
);

export const ERROR_KINDS = ["timeout", "auth_required", "upstream", "config", "tool_error", "internal", "cancelled"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];
export type ActivitySource = "gateway" | "bridge" | "web_playground";
export type ActivityStatus = "ok" | "error" | "denied" | "pending";
export type TargetKind = "mcp_server" | "custom_tool" | "builtin";

/** Has no foreign keys, so deleting a machine, project or server never erases its history. */
export const activityLogs = sqliteTable(
    "activity_logs",
    {
        id: id(),
        userId: integer().notNull(),
        source: text().$type<ActivitySource>().notNull(),
        machineId: integer(),
        machineName: text(),
        machineTokenId: integer(),
        projectId: integer(),
        projectKey: text(),
        agentSlug: text(),
        agentRaw: text(),
        mcpMethod: text().notNull(),
        targetKind: text().$type<TargetKind>(),
        mcpServerId: integer(),
        serverSlug: text(),
        customToolId: integer(),
        toolName: text(),
        status: text().$type<ActivityStatus>().notNull(),
        errorKind: text().$type<ErrorKind>(),
        requestSummary: text({ mode: "json" }).$type<unknown>(),
        responseSummary: text({ mode: "json" }).$type<unknown>(),
        consoleOutput: text(),
        durationMs: integer().notNull().default(0),
        clientIp: text(),
        createdAt: createdAt(),
    },
    (t) => [index("activity_logs_user_created").on(t.userId, t.createdAt, t.id), index("activity_logs_user_status").on(t.userId, t.status)],
);

export type UploadStatus = "reserved" | "uploaded" | "consumed" | "expired";

export const stagedUploads = sqliteTable(
    "staged_uploads",
    {
        id: id(),
        publicId: text().notNull().unique(),
        ticketHash: text().unique(),
        userId: userId(),
        machineId: integer(),
        filename: text().notNull(),
        mimeType: text().notNull(),
        reservedSizeBytes: integer().notNull(),
        actualSizeBytes: integer(),
        storagePath: text(),
        sha256: text(),
        status: text().$type<UploadStatus>().notNull(),
        uploadExpiresAt: timestamp().notNull(),
        expiresAt: timestamp().notNull(),
        createdAt: createdAt(),
        updatedAt: updatedAt(),
    },
    (t) => [
        index("staged_uploads_user_status").on(t.userId, t.status),
        index("staged_uploads_expires").on(t.expiresAt),
        foreignKey({ columns: [t.machineId, t.userId], foreignColumns: [machines.id, machines.userId] }).onDelete("cascade"),
    ],
);

/** A browser sign-in to an upstream OAuth provider or an SSO provider that has not come back yet. */
export const oauthFlows = sqliteTable("oauth_flows", {
    state: text().primaryKey(),
    /** `upstream` for an MCP server's OAuth, `sso` for signing in to mcp-manager. */
    kind: text().$type<"upstream" | "sso">().notNull(),
    userId: integer(),
    mcpServerId: integer(),
    /** Encrypted JSON: PKCE verifier and whatever else the callback needs. */
    payload: text().notNull(),
    expiresAt: timestamp().notNull(),
    createdAt: createdAt(),
});

export type User = typeof users.$inferSelect;
export type Machine = typeof machines.$inferSelect;
export type Project = typeof projects.$inferSelect;
export type MachineToken = typeof machineTokens.$inferSelect;
export type Credential = typeof credentials.$inferSelect;
export type McpServer = typeof mcpServers.$inferSelect;
export type McpTool = typeof mcpTools.$inferSelect;
export type CustomTool = typeof customTools.$inferSelect;
export type McpAssignment = typeof mcpAssignments.$inferSelect;
export type ActivityLog = typeof activityLogs.$inferSelect;
export type StagedUpload = typeof stagedUploads.$inferSelect;
