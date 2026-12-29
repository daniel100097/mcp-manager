import { and, asc, eq, inArray, isNull, min, or } from "drizzle-orm";
import {
    type CustomTool,
    customTools,
    db,
    localToolDefinitions,
    type McpAssignment,
    type McpServer,
    type McpTool,
    mcpAssignments,
    mcpServers,
    mcpTools,
    type RawToolDefinition,
    users,
} from "../db";
import { type AssignmentTarget, isCurrentAssignment, targetCondition } from "./assignments";
import { extractUploadFields, wireInputSchema } from "./custom-tools";

/** Who is asking: a machine, and the project on it the agent works on, if any. */
export interface PolicyInput {
    userId: number;
    machineId: number;
    projectId: number | null;
}

export interface EffectiveTool {
    targetKind: "mcp_server" | "custom_tool";
    mcpToolId: number | null;
    mcpServerId: number | null;
    customToolId: number | null;
    serverName: string;
    serverSlug: string;
    upstreamName: string;
    exposedName: string;
    /** The definition sent to agents in `tools/list`, apart from its name. */
    rawDefinition: RawToolDefinition;
    description: string | null;
    inputSchema: Record<string, unknown>;
    uploadFields: string[];
    /** Where the agent gets it from: its machine, or only this project. */
    sourceScope: "machine" | "project";
    isLocal: boolean;
}

export type ResolvedToolCall =
    | {
          kind: "upstream";
          server: McpServer;
          tool: McpTool;
          /** The server to connect to: `server` itself, or the shared server it links to. */
          connection: McpServer;
      }
    | { kind: "custom"; tool: CustomTool };

export type PolicyDenial =
    | { reason: "not_found" }
    | { reason: "server_disabled"; slug: string }
    | { reason: "not_assigned"; slug: string }
    | { reason: "tool_disabled"; name: string }
    | { reason: "no_longer_shared"; slug: string };

export function denialMessage(denial: PolicyDenial): string {
    switch (denial.reason) {
        case "not_found":
            return "Tool not found or not available in this context.";
        case "server_disabled":
            return `MCP server \`${denial.slug}\` is currently disabled.`;
        case "not_assigned":
            return `\`${denial.slug}\` is not assigned to this machine or project.`;
        case "tool_disabled":
            return `Tool \`${denial.name}\` is disabled on its MCP server.`;
        case "no_longer_shared":
            return `\`${denial.slug}\` is a shared MCP server whose owner no longer offers it or this tool.`;
    }
}

export const isLocalServer = (server: Pick<McpServer, "transportMode">) => server.transportMode === "local_stdio";
export const isLinkedServer = (server: Pick<McpServer, "linkedServerId">) => server.linkedServerId !== null;

/** Whether the server's tools and calls stay on the machine, unknown to this application. */
export const isLocalOnlyServer = (server: Pick<McpServer, "transportMode" | "localConfig">) =>
    isLocalServer(server) && server.localConfig?.localOnly === true;

const ownerEnabled = (server: McpServer) =>
    !!db
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.id, server.userId), isNull(users.disabledAt)))
        .get();

/** Whether other users may currently reach this server through their linked servers. */
export const isOfferedToOthers = (server: McpServer) =>
    server.shareMode === "with_credentials" &&
    server.isEnabled &&
    !isLinkedServer(server) &&
    !isLocalServer(server) &&
    ownerEnabled(server);

/** Whether other users may currently copy this server's settings into a server of their own. */
export const isOfferedAsTemplate = (server: McpServer) =>
    server.shareMode === "template" && !isLinkedServer(server) && ownerEnabled(server);

export function toolDescription(definition: RawToolDefinition): string | null {
    return typeof definition.description === "string" ? definition.description : null;
}

export function toolInputSchema(definition: RawToolDefinition): Record<string, unknown> {
    return definition.inputSchema ?? { type: "object", properties: {} };
}

/** `machine` or `project` when `assignment` reaches the machine and project in `input`. */
function scopeOf(input: PolicyInput, assignment: McpAssignment): "machine" | "project" | null {
    if (assignment.machineId === input.machineId) return "machine";
    if (input.projectId !== null && assignment.projectId === input.projectId) return "project";
    return null;
}

/** The tools an agent gets: everything added to its machine, and everything added to its project. */
export function resolveEffectiveTools(input: PolicyInput): EffectiveTool[] {
    const assignments = db
        .select()
        .from(mcpAssignments)
        .where(and(eq(mcpAssignments.userId, input.userId), isCurrentAssignment()))
        .all();

    const serverScopes = new Map<number, "machine" | "project">();
    const customScopes = new Map<number, "machine" | "project">();
    for (const assignment of assignments) {
        const scope = scopeOf(input, assignment);
        if (!scope) continue;
        const [scopes, targetId] =
            assignment.mcpServerId !== null ? [serverScopes, assignment.mcpServerId] : [customScopes, assignment.customToolId!];
        // A machine assignment wins: it is where the project inherits the server from.
        if (scope === "machine" || !scopes.has(targetId)) scopes.set(targetId, scope);
    }

    const effective: EffectiveTool[] = [];

    const servers = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.userId, input.userId), eq(mcpServers.isEnabled, true)))
        .all();
    const offeredSources = offeredSharedSources(servers);
    const activeServers = new Map(
        servers
            .filter((server) => serverScopes.has(server.id))
            .filter((server) => server.linkedServerId === null || offeredSources.has(server.linkedServerId))
            .map((server) => [server.id, server]),
    );

    if (activeServers.size > 0) {
        const tools = db
            .select()
            .from(mcpTools)
            .where(and(eq(mcpTools.userId, input.userId), eq(mcpTools.isRemovedUpstream, false), eq(mcpTools.isEnabled, true)))
            .all();

        const local = new Map(
            db
                .select({ id: localToolDefinitions.mcpToolId, definition: localToolDefinitions.rawDefinition })
                .from(localToolDefinitions)
                .where(
                    and(
                        eq(localToolDefinitions.userId, input.userId),
                        eq(localToolDefinitions.machineId, input.machineId),
                        eq(localToolDefinitions.isAvailable, true),
                    ),
                )
                .all()
                .map((row) => [row.id, row.definition]),
        );
        for (const tool of tools) {
            const server = activeServers.get(tool.mcpServerId);
            if (!server || isLocalOnlyServer(server)) continue;
            const rawDefinition = isLocalServer(server) ? local.get(tool.id) : tool.rawDefinition;
            if (!rawDefinition) continue;
            effective.push({
                targetKind: "mcp_server",
                mcpToolId: tool.id,
                mcpServerId: server.id,
                customToolId: null,
                serverName: server.name,
                serverSlug: server.slug,
                upstreamName: tool.upstreamName,
                exposedName: tool.exposedName,
                rawDefinition,
                description: toolDescription(rawDefinition),
                inputSchema: toolInputSchema(rawDefinition),
                uploadFields: [],
                sourceScope: serverScopes.get(server.id)!,
                isLocal: isLocalServer(server),
            });
        }
    }

    const custom = db
        .select()
        .from(customTools)
        .where(and(eq(customTools.userId, input.userId), eq(customTools.isEnabled, true)))
        .all();

    for (const tool of custom) {
        const scope = customScopes.get(tool.id);
        if (!scope) continue;

        const uploadFields = extractUploadFields(tool.inputSchema);
        effective.push({
            targetKind: "custom_tool",
            mcpToolId: null,
            mcpServerId: null,
            customToolId: tool.id,
            serverName: "Custom Tool",
            serverSlug: "custom",
            upstreamName: tool.slug,
            exposedName: tool.exposedName,
            rawDefinition: {
                name: tool.exposedName,
                description: tool.description,
                inputSchema: wireInputSchema(tool.inputSchema),
                ...(uploadFields.length > 0 ? { _meta: { "io.mcp-manager/uploadFields": uploadFields } } : {}),
            },
            description: tool.description,
            inputSchema: tool.inputSchema,
            uploadFields,
            sourceScope: scope,
            isLocal: false,
        });
    }

    return effective.sort((a, b) => a.exposedName.localeCompare(b.exposedName));
}

type Authorization = { ok: true; call: ResolvedToolCall } | { ok: false; denial: PolicyDenial };
const deny = (denial: PolicyDenial): Authorization => ({ ok: false, denial });

/** Re-evaluates the whole policy for one `tools/call`. */
export function authorizeToolCall(input: PolicyInput, exposedName: string): Authorization {
    // MCP tools are named around custom tools, so a name belongs to at most one of them.
    const custom = db
        .select()
        .from(customTools)
        .where(and(eq(customTools.userId, input.userId), eq(customTools.exposedName, exposedName)))
        .get();
    if (custom) {
        if (!custom.isEnabled) return deny({ reason: "tool_disabled", name: custom.exposedName });
        if (!isAssigned(input, { customToolId: custom.id })) return deny({ reason: "not_assigned", slug: custom.exposedName });
        return { ok: true, call: { kind: "custom", tool: custom } };
    }

    const tool = db
        .select()
        .from(mcpTools)
        .where(and(eq(mcpTools.userId, input.userId), eq(mcpTools.exposedName, exposedName), eq(mcpTools.isRemovedUpstream, false)))
        .get();
    if (!tool) return deny({ reason: "not_found" });

    const server = db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.id, tool.mcpServerId), eq(mcpServers.userId, input.userId)))
        .get();
    if (!server) return deny({ reason: "not_found" });
    if (!server.isEnabled) return deny({ reason: "server_disabled", slug: server.slug });
    if (!isAssigned(input, { mcpServerId: server.id })) return deny({ reason: "not_assigned", slug: server.slug });
    if (!tool.isEnabled) return deny({ reason: "tool_disabled", name: tool.exposedName });

    if (isLocalServer(server)) {
        const reported = db
            .select({ id: localToolDefinitions.mcpToolId })
            .from(localToolDefinitions)
            .where(
                and(
                    eq(localToolDefinitions.userId, input.userId),
                    eq(localToolDefinitions.machineId, input.machineId),
                    eq(localToolDefinitions.mcpToolId, tool.id),
                    eq(localToolDefinitions.isAvailable, true),
                ),
            )
            .get();
        if (!reported || isLocalOnlyServer(server)) return deny({ reason: "not_found" });
    }

    const connection = connectionServer(server, tool.upstreamName);
    if (!connection) return deny({ reason: "no_longer_shared", slug: server.slug });

    return { ok: true, call: { kind: "upstream", server, tool, connection } };
}

/**
 * The server whose endpoint and credentials serve calls to `server`: itself, or the shared server it links
 * to. Null when a linked server's owner no longer offers the server or the tool.
 */
export function connectionServer(server: McpServer, upstreamTool: string): McpServer | null {
    if (server.linkedServerId === null) return server;

    const source = db.select().from(mcpServers).where(eq(mcpServers.id, server.linkedServerId)).get();
    if (!source || !isOfferedToOthers(source)) return null;

    const offered = db
        .select({ id: mcpTools.id })
        .from(mcpTools)
        .where(
            and(
                eq(mcpTools.mcpServerId, source.id),
                eq(mcpTools.upstreamName, upstreamTool),
                eq(mcpTools.isEnabled, true),
                eq(mcpTools.isRemovedUpstream, false),
            ),
        )
        .get();
    return offered ? source : null;
}

/** The shared servers that `servers` link to and whose owners still offer them, by id. */
function offeredSharedSources(servers: McpServer[]): Map<number, McpServer> {
    const sourceIds = servers.map((server) => server.linkedServerId).filter((id) => id !== null);
    if (sourceIds.length === 0) return new Map();

    const sources = db.select().from(mcpServers).where(inArray(mcpServers.id, sourceIds)).all();
    return new Map(sources.filter(isOfferedToOthers).map((source) => [source.id, source]));
}

/** Why agents get no working tools from an MCP server or custom tool, wherever it is added. */
export type AvailabilityProblem = "disabled" | "no_longer_shared" | "auth_required" | "sync_error";

/** The known problem of each of `servers`, by id. Null for one that should work. */
export function serverProblems(servers: McpServer[]): Map<number, AvailabilityProblem | null> {
    const offeredSources = offeredSharedSources(servers);

    const problemOf = (server: McpServer): AvailabilityProblem | null => {
        if (!server.isEnabled) return "disabled";
        // A local server may start on one machine and fail on another, but only the last report is stored.
        if (isLocalServer(server)) return null;
        const connection = server.linkedServerId === null ? server : offeredSources.get(server.linkedServerId);
        if (!connection) return "no_longer_shared";
        if (connection.syncStatus === "auth_required") return "auth_required";
        return connection.syncStatus === "error" ? "sync_error" : null;
    };
    return new Map(servers.map((server) => [server.id, problemOf(server)]));
}

/** Local servers the bridge on this machine should run for the current project. */
export function resolveLocalServers(input: PolicyInput): McpServer[] {
    return db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.userId, input.userId), eq(mcpServers.isEnabled, true), eq(mcpServers.transportMode, "local_stdio")))
        .orderBy(asc(mcpServers.slug))
        .all()
        .filter((server) => isAssigned(input, { mcpServerId: server.id }));
}

/** Matches the assignments that give the machine or the project in `input` something right now. */
const reaches = (input: PolicyInput) =>
    and(
        eq(mcpAssignments.userId, input.userId),
        input.projectId === null
            ? eq(mcpAssignments.machineId, input.machineId)
            : or(eq(mcpAssignments.machineId, input.machineId), eq(mcpAssignments.projectId, input.projectId)),
        isCurrentAssignment(),
    );

/** Whether the server or custom tool is added to the machine or the project in `input`. */
export function isAssigned(input: PolicyInput, target: AssignmentTarget): boolean {
    return (
        db
            .select({ id: mcpAssignments.id })
            .from(mcpAssignments)
            .where(and(reaches(input), targetCondition(target)))
            .get() !== undefined
    );
}

/** When the next temporary access of the machine or the project in `input` ends. Null if none is temporary. */
export function nextAccessEnd(input: PolicyInput): Date | null {
    return (
        db
            .select({ end: min(mcpAssignments.expiresAt) })
            .from(mcpAssignments)
            .where(reaches(input))
            .get()?.end ?? null
    );
}
