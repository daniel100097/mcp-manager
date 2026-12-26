import { and, asc, eq, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
    type AuthInjectionConfig,
    type AuthMode,
    credentials,
    customTools,
    db,
    isUniqueViolation,
    type LocalServerConfig,
    type McpAssignment,
    type McpServer,
    machines,
    mcpAssignments,
    mcpServers,
    mcpTools,
    type Project,
    projects,
} from "../db";
import {
    type AssignmentScope,
    type AssignmentTarget,
    accessEnd,
    addAssignment,
    isCurrentAssignment,
    MAX_ACCESS_MINUTES,
    targetCondition,
} from "../domain/assignments";
import { createStaticSecret } from "../domain/credentials";
import { isLinkedServer, isLocalOnlyServer, isLocalServer } from "../domain/policy";
import { normalizeProjectKey, normalizeServerSlug, slugifyCredential } from "../domain/slugs";
import { env } from "../env";
import { FORBIDDEN_CUSTOM_HEADERS, sessionPool } from "../upstream/client";
import { updateStoredCredential } from "../upstream/credentials";
import { validateOutboundUrl } from "../upstream/ssrf";
import { scheduleSync, syncLinkedServers, syncTools } from "../upstream/sync";
import type { GatewayContext } from "./context";
import type { ToolDefinition } from "./protocol";

/**
 * Built-in gateway tools that let an agent manage its owner's mcp-manager setup. They are offered only
 * while the owner has switched agent management on, and they never return a stored secret.
 */

const GET_SETUP = "mcp_manager__get_setup";
const SET_SERVER_ENABLED = "mcp_manager__set_server_enabled";
const SET_TOOL_ENABLED = "mcp_manager__set_tool_enabled";
const ASSIGN = "mcp_manager__assign";
const UNASSIGN = "mcp_manager__unassign";
const CREATE_REMOTE_SERVER = "mcp_manager__create_remote_server";
const CREATE_LOCAL_SERVER = "mcp_manager__create_local_server";
const SET_CREDENTIAL = "mcp_manager__set_credential";
const SYNC_SERVER = "mcp_manager__sync_server";

/** What a management tool answers: a value for the agent, or a message such as a missing server. */
export type ManagementOutcome = { ok: true; value: unknown } | { ok: false; message: string };

const done = (value: unknown): ManagementOutcome => ({ ok: true, value });
const refused = (message: string): ManagementOutcome => ({ ok: false, message });

const unknown = (kind: string, name: string) => refused(`There is no ${kind} \`${name}\`. Call mcp_manager__get_setup to see what exists.`);
const slugTaken = (slug: string) => refused(`There already is an MCP server with the slug \`${slug}\`. Pass a different \`slug\`.`);

const text = z.string();
const optionalText = z.string().nullish();

const serverSwitch = z.object({ server: text, enabled: z.boolean() });
const toolSwitch = z.object({ tool: text, enabled: z.boolean() });
const placement = z.object({ server: optionalText, custom_tool: optionalText, machine: optionalText, project: optionalText });
const newPlacement = placement.extend({ expires_in_minutes: z.number().int().min(1).max(MAX_ACCESS_MINUTES).nullish() });
const newRemoteServer = z.object({
    name: text,
    slug: optionalText,
    endpoint_url: text,
    auth_mode: optionalText,
    secret: optionalText,
    header_name: optionalText,
    scheme: optionalText,
    query_param: optionalText,
});
const newLocalServer = z.object({
    name: text,
    slug: optionalText,
    command: text,
    args: z.array(text).default([]),
    env: z.record(text, text).default({}),
    cwd: optionalText,
    secret_env: optionalText,
    secret: optionalText,
    local_only: z.boolean().default(false),
});
const newSecret = z.object({ name: text, secret: text });
const serverRef = z.object({ server: text });

type Placement = z.infer<typeof placement>;

type Run<Schema extends z.ZodType> = (gateway: GatewayContext, input: z.infer<Schema>) => ManagementOutcome | Promise<ManagementOutcome>;

function tool<Schema extends z.ZodType>(schema: Schema, run: Run<Schema>) {
    return async (gateway: GatewayContext, args: Record<string, unknown>): Promise<ManagementOutcome> => {
        const input = schema.safeParse(args);
        if (!input.success) {
            const issue = input.error.issues[0];
            return refused(`Invalid arguments: ${[issue?.path.join("."), issue?.message].filter(Boolean).join(": ")}`);
        }
        return run(gateway, input.data);
    };
}

const TOOLS: Record<string, (gateway: GatewayContext, args: Record<string, unknown>) => Promise<ManagementOutcome>> = {
    [GET_SETUP]: async (gateway) => done(setup(gateway)),
    [SET_SERVER_ENABLED]: tool(serverSwitch, setServerEnabled),
    [SET_TOOL_ENABLED]: tool(toolSwitch, setToolEnabled),
    [ASSIGN]: tool(newPlacement, assign),
    [UNASSIGN]: tool(placement, unassign),
    [CREATE_REMOTE_SERVER]: tool(newRemoteServer, createRemoteServer),
    [CREATE_LOCAL_SERVER]: tool(newLocalServer, createLocalServer),
    [SET_CREDENTIAL]: tool(newSecret, setCredential),
    [SYNC_SERVER]: tool(serverRef, syncServer),
};

export function isManagementTool(name: string): boolean {
    return Object.hasOwn(TOOLS, name);
}

/** Runs one management tool for the account of `gateway`. */
export function callManagementTool(gateway: GatewayContext, name: string, args: Record<string, unknown>): Promise<ManagementOutcome> {
    const run = TOOLS[name];
    return run ? run(gateway, args) : Promise.resolve(refused(`Unknown management tool \`${name}\`.`));
}

export function managementToolDefinitions(): ToolDefinition[] {
    const scope = {
        server: { type: "string", description: "Slug of the MCP server (give this or custom_tool)" },
        custom_tool: { type: "string", description: "Slug of the custom tool (give this or server)" },
        machine: {
            type: "string",
            description:
                "Slug of the machine. Alone, the server goes to the whole machine; with project, it names the project's machine (default: this agent's machine)",
        },
        project: { type: "string", description: "Key of a project, to add the server to that project only" },
    };

    return [
        {
            name: GET_SETUP,
            description:
                "Show this mcp-manager account's setup: machines, projects, MCP servers with their tools, custom tools, where each is added, and the names of stored credentials. Never returns secrets.",
            inputSchema: { type: "object", properties: {} },
        },
        {
            name: SET_SERVER_ENABLED,
            description: "Switch an MCP server on or off everywhere it is added.",
            inputSchema: {
                type: "object",
                properties: {
                    server: { type: "string", description: "Slug of the MCP server" },
                    enabled: { type: "boolean" },
                },
                required: ["server", "enabled"],
            },
        },
        {
            name: SET_TOOL_ENABLED,
            description: "Switch one tool on or off everywhere its MCP server is added. Takes the tool name as listed by the gateway.",
            inputSchema: {
                type: "object",
                properties: {
                    tool: { type: "string", description: "Gateway name of the tool" },
                    enabled: { type: "boolean" },
                },
                required: ["tool", "enabled"],
            },
        },
        {
            name: ASSIGN,
            description:
                "Add an MCP server or custom tool to a machine (available there in every project) or to one project on a machine. A project always has everything its machine has. With expires_in_minutes it is removed again by itself.",
            inputSchema: {
                type: "object",
                properties: {
                    ...scope,
                    expires_in_minutes: {
                        type: "integer",
                        minimum: 1,
                        maximum: MAX_ACCESS_MINUTES,
                        description: "Give access only for this long; without it, access stays until it is removed",
                    },
                },
            },
        },
        {
            name: UNASSIGN,
            description: "Remove an MCP server or custom tool from a machine or project.",
            inputSchema: { type: "object", properties: scope },
        },
        {
            name: CREATE_REMOTE_SERVER,
            description:
                "Register a remote Streamable HTTP MCP server. A secret given here is stored as a new credential and can not be read back. OAuth servers must be connected in the web UI.",
            inputSchema: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    slug: { type: "string", description: "Optional short identifier; derived from the name by default" },
                    endpoint_url: { type: "string", description: "HTTPS URL of the MCP endpoint" },
                    auth_mode: {
                        type: "string",
                        enum: ["none", "bearer_token", "custom_header", "query_param"],
                        description: "Default none",
                    },
                    secret: { type: "string", description: "Token or key for auth_mode other than none" },
                    header_name: { type: "string", description: "For custom_header" },
                    scheme: { type: "string", description: "Optional prefix for custom_header, e.g. Token" },
                    query_param: { type: "string", description: "For query_param" },
                },
                required: ["name", "endpoint_url"],
            },
        },
        {
            name: CREATE_LOCAL_SERVER,
            description:
                "Register a stdio MCP server and add it to the machine this agent runs on, where mcp-manager-bridge starts it at its next tool listing.",
            inputSchema: {
                type: "object",
                properties: {
                    name: { type: "string" },
                    slug: { type: "string", description: "Optional short identifier; derived from the name by default" },
                    command: { type: "string", description: "Executable, resolved through PATH on the machine" },
                    args: { type: "array", items: { type: "string" } },
                    env: {
                        type: "object",
                        additionalProperties: { type: "string" },
                        description: "Plain environment variables; not for secrets",
                    },
                    cwd: { type: "string" },
                    secret_env: { type: "string", description: "Environment variable that receives `secret`" },
                    secret: { type: "string", description: "Stored as a new credential; can not be read back" },
                    local_only: {
                        type: "boolean",
                        description: "Keep this server's tools and calls on the machine, unknown to mcp-manager",
                    },
                },
                required: ["name", "command"],
            },
        },
        {
            name: SET_CREDENTIAL,
            description:
                "Store a secret as a credential, or replace the secret of the credential with that name. The value can not be read back.",
            inputSchema: {
                type: "object",
                properties: {
                    name: { type: "string", description: "Name of the credential" },
                    secret: { type: "string" },
                },
                required: ["name", "secret"],
            },
        },
        {
            name: SYNC_SERVER,
            description: "Fetch the current tool list of a remote MCP server.",
            inputSchema: {
                type: "object",
                properties: { server: { type: "string", description: "Slug of the MCP server" } },
                required: ["server"],
            },
        },
    ];
}

function setup(gateway: GatewayContext) {
    const { userId } = gateway;
    const userMachines = db.select().from(machines).where(eq(machines.userId, userId)).orderBy(asc(machines.slug)).all();
    const userProjects = db.select().from(projects).where(eq(projects.userId, userId)).orderBy(asc(projects.projectKey)).all();
    const servers = db.select().from(mcpServers).where(eq(mcpServers.userId, userId)).orderBy(asc(mcpServers.slug)).all();
    const tools = db
        .select()
        .from(mcpTools)
        .where(and(eq(mcpTools.userId, userId), eq(mcpTools.isRemovedUpstream, false)))
        .orderBy(asc(mcpTools.exposedName))
        .all();
    const custom = db.select().from(customTools).where(eq(customTools.userId, userId)).orderBy(asc(customTools.slug)).all();
    const stored = db.select().from(credentials).where(eq(credentials.userId, userId)).orderBy(asc(credentials.slug)).all();
    const assignments = db
        .select()
        .from(mcpAssignments)
        .where(and(eq(mcpAssignments.userId, userId), isCurrentAssignment()))
        .all();

    const machineSlug = (id: number) => userMachines.find((machine) => machine.id === id)?.slug ?? null;

    const addedTo = (isTarget: (assignment: McpAssignment) => boolean) => {
        const targeted = assignments.filter(isTarget);
        const temporary = targeted.filter((assignment) => assignment.expiresAt !== null);
        return {
            added_to_machines: targeted.flatMap((assignment) =>
                assignment.machineId === null ? [] : (machineSlug(assignment.machineId) ?? []),
            ),
            added_to_projects: targeted.flatMap((assignment) => {
                const project = userProjects.find((candidate) => candidate.id === assignment.projectId);
                return project ? [{ project: project.projectKey, machine: machineSlug(project.machineId) }] : [];
            }),
            ...(temporary.length > 0 && {
                temporary_access: temporary.map((assignment) => {
                    const project = userProjects.find((candidate) => candidate.id === assignment.projectId);
                    return {
                        machine: machineSlug(project?.machineId ?? assignment.machineId!),
                        project: project?.projectKey ?? null,
                        expires_at: assignment.expiresAt,
                    };
                }),
            }),
        };
    };

    return {
        this_connection: { machine: machineSlug(gateway.machineId), project: gateway.projectKey, agent: gateway.agentSlug },
        machines: userMachines.map((machine) => ({ slug: machine.slug, name: machine.name, enabled: machine.isEnabled })),
        projects: userProjects.map((project) => ({ key: project.projectKey, name: project.name, machine: machineSlug(project.machineId) })),
        mcp_servers: servers.map((server) => ({
            slug: server.slug,
            name: server.name,
            tool_prefix: server.toolPrefix,
            kind: isLocalServer(server) ? "local" : isLinkedServer(server) ? "shared_by_another_user" : "remote",
            enabled: server.isEnabled,
            // Only the host: a URL's path or query may carry a secret.
            endpoint_host: endpointHost(server.endpointUrl),
            command: server.localConfig?.command ?? null,
            local_only: isLocalOnlyServer(server),
            credential: stored.find((credential) => credential.id === server.credentialId)?.name ?? null,
            tools: tools
                .filter((tool) => tool.mcpServerId === server.id)
                .map((tool) => ({ name: tool.exposedName, enabled: tool.isEnabled })),
            ...addedTo((assignment) => assignment.mcpServerId === server.id),
        })),
        custom_tools: custom.map((customTool) => ({
            slug: customTool.slug,
            name: customTool.name,
            tool: customTool.exposedName,
            enabled: customTool.isEnabled,
            ...addedTo((assignment) => assignment.customToolId === customTool.id),
        })),
        credentials: stored.map((credential) => ({ name: credential.name, kind: credential.kind })),
    };
}

function endpointHost(endpointUrl: string): string | null {
    try {
        return new URL(endpointUrl).hostname || null;
    } catch {
        return null;
    }
}

function findServer(userId: number, slug: string): McpServer | undefined {
    return db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.userId, userId), eq(mcpServers.slug, slug.trim())))
        .get();
}

async function setServerEnabled(gateway: GatewayContext, input: z.infer<typeof serverSwitch>): Promise<ManagementOutcome> {
    const server = findServer(gateway.userId, input.server);
    if (!server) return unknown("MCP server", input.server);

    db.update(mcpServers)
        .set({ isEnabled: input.enabled })
        .where(and(eq(mcpServers.id, server.id), eq(mcpServers.userId, gateway.userId)))
        .run();
    if (!isLocalServer(server) && !isLinkedServer(server)) {
        await sessionPool.evictServer(server.id);
        if (input.enabled && !server.isEnabled && server.syncStatus === "pending") scheduleSync(server.id);
    }

    return done({ server: server.slug, enabled: input.enabled });
}

function setToolEnabled(gateway: GatewayContext, input: z.infer<typeof toolSwitch>): ManagementOutcome {
    const { userId } = gateway;

    const custom = db
        .select()
        .from(customTools)
        .where(and(eq(customTools.userId, userId), eq(customTools.exposedName, input.tool)))
        .get();
    if (custom) {
        db.update(customTools).set({ isEnabled: input.enabled }).where(eq(customTools.id, custom.id)).run();
        return done({ tool: custom.exposedName, enabled: input.enabled });
    }

    const mcpTool = db
        .select()
        .from(mcpTools)
        .where(and(eq(mcpTools.userId, userId), eq(mcpTools.exposedName, input.tool)))
        .get();
    if (!mcpTool) return unknown("tool", input.tool);

    db.update(mcpTools).set({ isEnabled: input.enabled }).where(eq(mcpTools.id, mcpTool.id)).run();
    syncLinkedServers(mcpTool.mcpServerId);

    return done({ tool: mcpTool.exposedName, enabled: input.enabled });
}

/** What a placement refers to once its slugs are resolved against the caller's account. */
interface ResolvedPlacement {
    server: McpServer | null;
    target: AssignmentTarget;
    machineId: number | null;
    project: Project | null;
    /** The server's or custom tool's slug. */
    label: string;
    /** "machine `laptop`" or "project `acme-api`". */
    scope: string;
}

function resolvePlacement(gateway: GatewayContext, input: Placement): ResolvedPlacement | ManagementOutcome {
    const { userId } = gateway;
    const serverSlug = input.server ?? null;
    const customToolSlug = input.custom_tool ?? null;

    let server: McpServer | null = null;
    let target: AssignmentTarget;
    let label: string;
    if (serverSlug !== null && customToolSlug === null) {
        server = findServer(userId, serverSlug) ?? null;
        if (!server) return unknown("MCP server", serverSlug);
        target = { mcpServerId: server.id };
        label = server.slug;
    } else if (serverSlug === null && customToolSlug !== null) {
        const custom = db
            .select()
            .from(customTools)
            .where(and(eq(customTools.userId, userId), eq(customTools.slug, customToolSlug)))
            .get();
        if (!custom) return unknown("custom tool", customToolSlug);
        target = { customToolId: custom.id };
        label = custom.slug;
    } else {
        return refused("Give exactly one of `server` or `custom_tool`.");
    }

    const machineSlug = input.machine ?? null;
    const machine =
        machineSlug === null
            ? null
            : db
                  .select()
                  .from(machines)
                  .where(and(eq(machines.userId, userId), eq(machines.slug, machineSlug)))
                  .get();
    if (machineSlug !== null && !machine) return unknown("machine", machineSlug);

    const projectKey = input.project ?? null;
    if (projectKey === null) {
        if (!machine) return refused("Give a `machine`, a `project`, or both.");
        return { server, target, machineId: machine.id, project: null, label, scope: `machine \`${machine.slug}\`` };
    }

    // Without a machine, a project is one of those the agent works in: a project on its own machine.
    const project = db
        .select()
        .from(projects)
        .where(
            and(
                eq(projects.userId, userId),
                eq(projects.machineId, machine?.id ?? gateway.machineId),
                eq(projects.projectKey, normalizeProjectKey(projectKey) ?? ""),
            ),
        )
        .get();
    if (!project) return unknown("project", projectKey);
    return { server, target, machineId: null, project, label, scope: `project \`${project.projectKey}\`` };
}

const isRefusal = (resolved: ResolvedPlacement | ManagementOutcome): resolved is ManagementOutcome => "ok" in resolved;

function placedAssignment(userId: number, { target, project, machineId }: ResolvedPlacement): McpAssignment | undefined {
    return db
        .select()
        .from(mcpAssignments)
        .where(
            and(
                eq(mcpAssignments.userId, userId),
                targetCondition(target),
                project ? eq(mcpAssignments.projectId, project.id) : eq(mcpAssignments.machineId, machineId!),
                isCurrentAssignment(),
            ),
        )
        .get();
}

function assign(gateway: GatewayContext, input: z.infer<typeof newPlacement>): ManagementOutcome {
    const resolved = resolvePlacement(gateway, input);
    if (isRefusal(resolved)) return resolved;
    const { server, project, label, scope } = resolved;

    if (server && isLocalServer(server)) {
        // The bridge hands a local server's stored secret to the machine and runs its command there,
        // so an agent may neither pull such a secret to itself nor start commands on other machines.
        if (server.credentialId !== null) return refused(`\`${server.slug}\` injects a stored credential. Add it in the web UI.`);
        if ((resolved.machineId ?? project?.machineId) !== gateway.machineId) {
            return refused(
                `\`${server.slug}\` is a local server. Through these tools it can only be added to the machine this agent runs on, or its projects.`,
            );
        }
    }

    const assignmentScope: AssignmentScope = project ? { project } : { machineId: resolved.machineId! };
    const expiresAt = accessEnd(input.expires_in_minutes);
    const added = addAssignment(gateway.userId, resolved.target, assignmentScope, expiresAt);
    if (!added.ok && added.refusal === "on_project_machine") {
        return refused(`The machine of ${scope} already has \`${label}\`, so the project has it too.`);
    }

    if (!added.ok) {
        // Adding it again is fine, but must not look like it changed when access ends.
        const existing = placedAssignment(gateway.userId, resolved);
        if (existing?.expiresAt || expiresAt) {
            const end = existing?.expiresAt ? `until ${existing.expiresAt.toISOString()}` : "without a time limit";
            return refused(`\`${label}\` is already added to ${scope} ${end}. The account owner can change that in the web UI.`);
        }
    }

    return done({ added: label, to: scope, ...(expiresAt && { expires_at: expiresAt }) });
}

function unassign(gateway: GatewayContext, input: Placement): ManagementOutcome {
    const resolved = resolvePlacement(gateway, input);
    if (isRefusal(resolved)) return resolved;
    const { label, scope } = resolved;

    const assignment = placedAssignment(gateway.userId, resolved);
    if (!assignment) return refused(`\`${label}\` is not added to ${scope}.`);

    db.delete(mcpAssignments).where(eq(mcpAssignments.id, assignment.id)).run();
    return done({ removed: label, from: scope });
}

/** The text of an optional argument, or null when it is absent or blank. */
const given = (value: string | null | undefined) => value?.trim() || null;

function serverSlug(name: string, slug: string | null | undefined) {
    return normalizeServerSlug(given(slug) ?? name);
}

const isHeaderName = (name: string) => /^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name);
/** Whether `value` holds a character no HTTP header value may contain. */
function hasControlCharacters(value: string): boolean {
    return Array.from(value).some((character) => {
        const code = character.charCodeAt(0);
        return (code < 32 && code !== 9) || code === 127;
    });
}

function createRemoteServer(gateway: GatewayContext, input: z.infer<typeof newRemoteServer>): ManagementOutcome {
    const endpoint = validateOutboundUrl(input.endpoint_url, env().allowPrivateUpstreamUrls);
    if (!endpoint.ok) return refused(endpoint.message);

    const slug = serverSlug(input.name, input.slug);
    if (!slug.ok) return refused(slug.message);

    const authMode = input.auth_mode ?? "none";
    const secret = given(input.secret);
    const headerName = given(input.header_name);
    const queryParam = given(input.query_param);

    if (!["none", "bearer_token", "custom_header", "query_param"].includes(authMode)) {
        return refused(`auth_mode \`${authMode}\` is not supported here. OAuth servers are connected in the web UI.`);
    }
    if (authMode !== "none" && !secret) return refused(`\`secret\` is required for auth_mode \`${authMode}\`.`);
    if (authMode === "custom_header") {
        if (!headerName) return refused("`header_name` is required for auth_mode `custom_header`.");
        const lower = headerName.toLowerCase();
        if (FORBIDDEN_CUSTOM_HEADERS.includes(lower) || !isHeaderName(lower)) {
            return refused(`\`${headerName}\` can not be used as the header name.`);
        }
        if (input.scheme && hasControlCharacters(input.scheme)) {
            return refused("`scheme` contains characters that are not allowed in a header.");
        }
    }
    if (authMode === "query_param" && !queryParam) return refused("`query_param` is required for auth_mode `query_param`.");

    const scheme = given(input.scheme);
    const authInjectionConfig: AuthInjectionConfig = {
        ...(headerName ? { headerName } : {}),
        ...(scheme ? { scheme } : {}),
        ...(queryParam ? { queryParam } : {}),
    };

    let server: McpServer;
    try {
        server = db.transaction((tx) => {
            const credential = authMode !== "none" && secret ? createStaticSecret(gateway.userId, `${input.name} secret`, secret) : null;
            return tx
                .insert(mcpServers)
                .values({
                    userId: gateway.userId,
                    name: input.name.trim(),
                    slug: slug.value,
                    endpointUrl: input.endpoint_url.trim(),
                    authMode: authMode as AuthMode,
                    credentialId: credential?.id ?? null,
                    authInjectionConfig,
                    syncStatus: "pending",
                })
                .returning()
                .get();
        });
    } catch (error) {
        if (isUniqueViolation(error)) return slugTaken(slug.value);
        throw error;
    }

    scheduleSync(server.id);

    return done({
        server: server.slug,
        next: "Its tools are being fetched. Add it to a machine or project with mcp_manager__assign.",
    });
}

const isEnvName = (name: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name);

function createLocalServer(gateway: GatewayContext, input: z.infer<typeof newLocalServer>): ManagementOutcome {
    const slug = serverSlug(input.name, input.slug);
    if (!slug.ok) return refused(slug.message);

    const command = input.command.trim();
    if (!command || /[\n\r\0]/.test(command)) return refused("`command` must be a single non-empty line.");

    const envNames = [...Object.keys(input.env), ...(typeof input.secret_env === "string" ? [input.secret_env] : [])];
    const invalidName = envNames.find((name) => !isEnvName(name));
    if (invalidName !== undefined) return refused(`\`${invalidName}\` is not a valid environment variable name.`);

    const secret = given(input.secret);
    const secretEnv = given(input.secret_env);
    if ((secret === null) !== (secretEnv === null)) return refused("Give `secret` and `secret_env` together, or neither.");

    const cwd = given(input.cwd);
    const localConfig: LocalServerConfig = {
        command,
        args: input.args,
        ...(Object.keys(input.env).length > 0 ? { env: input.env } : {}),
        ...(cwd ? { cwd } : {}),
        ...(secretEnv ? { secretEnv } : {}),
        localOnly: input.local_only,
    };

    let server: McpServer;
    try {
        server = db.transaction((tx) => {
            const credential = secret ? createStaticSecret(gateway.userId, `${input.name} secret`, secret) : null;
            const created = tx
                .insert(mcpServers)
                .values({
                    userId: gateway.userId,
                    name: input.name.trim(),
                    slug: slug.value,
                    endpointUrl: "",
                    transportMode: "local_stdio",
                    authMode: "none",
                    credentialId: credential?.id ?? null,
                    authInjectionConfig: {},
                    localConfig,
                    syncStatus: "pending",
                })
                .returning()
                .get();

            // Added here rather than through `assign`, which refuses local servers that carry a secret:
            // this secret was just supplied by the agent, so delivering it to the agent's machine reveals nothing.
            tx.insert(mcpAssignments).values({ userId: gateway.userId, mcpServerId: created.id, machineId: gateway.machineId }).run();

            return created;
        });
    } catch (error) {
        if (isUniqueViolation(error)) return slugTaken(slug.value);
        throw error;
    }

    return done({
        server: server.slug,
        added_to: "this machine",
        next: "mcp-manager-bridge starts it at its next tool listing.",
    });
}

async function setCredential(gateway: GatewayContext, input: z.infer<typeof newSecret>): Promise<ManagementOutcome> {
    const name = input.name.trim();
    const secret = input.secret.trim();
    if (!name || !secret) return refused("`name` and `secret` must not be empty.");

    const matches = db
        .select()
        .from(credentials)
        .where(
            and(
                eq(credentials.userId, gateway.userId),
                or(sql`${credentials.name} = ${name} COLLATE NOCASE`, eq(credentials.slug, slugifyCredential(name))),
            ),
        )
        .limit(2)
        .all();
    const [existing] = matches;
    if (matches.length > 1 || (existing && existing.name.toLowerCase() !== name.toLowerCase() && existing.slug !== name)) {
        return refused("Credential name is ambiguous. Rename it in the web UI or use a unique slug.");
    }
    if (!existing) {
        const created = createStaticSecret(gateway.userId, name, secret);
        return done({ credential: created.name, stored: "created" });
    }

    if (existing.kind !== "static_secret") {
        return refused(`\`${existing.name}\` is an OAuth credential. It is managed by connecting its server in the web UI.`);
    }

    await updateStoredCredential(existing, { secretValue: secret });

    return done({ credential: existing.name, stored: "replaced" });
}

async function syncServer(gateway: GatewayContext, input: z.infer<typeof serverRef>): Promise<ManagementOutcome> {
    const server = findServer(gateway.userId, input.server);
    if (!server) return unknown("MCP server", input.server);

    const outcome = await syncTools(server.id);

    return done({ server: server.slug, status: outcome.status, tool_count: outcome.toolCount, error: outcome.error });
}
