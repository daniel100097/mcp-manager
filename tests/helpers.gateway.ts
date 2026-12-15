import { expect, spyOn } from "bun:test";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { asc, eq } from "drizzle-orm";
import {
    type ActivityLog,
    activityLogs,
    type CustomTool,
    customTools,
    db,
    type Machine,
    type MachineToken,
    type McpServer,
    type McpTool,
    type machines,
    machineTokens,
    mcpAssignments,
    mcpServers,
    mcpTools,
    type Project,
    type User,
    users,
} from "../src/server/db";
import { generateMachineToken } from "../src/server/domain/tokens";
import { handleApiRequest } from "../src/server/http";
import { sessionPool } from "../src/server/upstream/client";
import * as sync from "../src/server/upstream/sync";
import { createMachine, createUser } from "./helpers";

export const CLIENT_IP = "203.0.113.7";

let sequence = 0;
const next = () => ++sequence;

/** A machine with a token, as an agent or a bridge on it connects. */
export interface Device {
    user: User;
    machine: Machine;
    token: MachineToken;
    authorization: string;
}

export function createToken(machine: Machine, overrides: Partial<typeof machineTokens.$inferInsert> = {}) {
    const generated = generateMachineToken();
    const token = db
        .insert(machineTokens)
        .values({
            userId: machine.userId,
            machineId: machine.id,
            name: "Token",
            tokenPrefix: generated.prefix,
            tokenHash: generated.hash,
            ...overrides,
        })
        .returning()
        .get();
    return { token, authorization: `Bearer ${generated.plaintext}` };
}

/** A new user's machine with a token. The token is locked to the agent `codex` unless `agent` says otherwise. */
export async function device(options: { agent?: string | null; machine?: Partial<typeof machines.$inferInsert> } = {}): Promise<Device> {
    const user = await createUser();
    const machine = createMachine(user, options.machine);
    const agent = options.agent === undefined ? "codex" : options.agent;
    return { user, machine, ...createToken(machine, { boundAgentSlug: agent }) };
}

export function allowAgentManagement(user: User, enabled = true): void {
    db.update(users).set({ agentManagementEnabled: enabled }).where(eq(users.id, user.id)).run();
}

export function createServer(user: User, overrides: Partial<typeof mcpServers.$inferInsert> = {}): McpServer {
    const slug = overrides.slug ?? `server_${next()}`;
    return db
        .insert(mcpServers)
        .values({ userId: user.id, name: slug, slug, endpointUrl: "https://mcp.example.com/mcp", ...overrides })
        .returning()
        .get();
}

export function createLocalServer(user: User, overrides: Partial<typeof mcpServers.$inferInsert> = {}): McpServer {
    return createServer(user, {
        name: "Local Notes",
        endpointUrl: "",
        transportMode: "local_stdio",
        localConfig: { command: "notes-mcp", args: ["--stdio"] },
        ...overrides,
    });
}

export function createTool(server: McpServer, upstreamName: string, overrides: Partial<typeof mcpTools.$inferInsert> = {}): McpTool {
    return db
        .insert(mcpTools)
        .values({
            userId: server.userId,
            mcpServerId: server.id,
            upstreamName,
            exposedName: upstreamName,
            rawDefinition: { name: upstreamName, description: `Runs ${upstreamName}`, inputSchema: { type: "object", properties: {} } },
            lastSeenAt: new Date(),
            ...overrides,
        })
        .returning()
        .get();
}

export function createCustomTool(user: User, overrides: Partial<typeof customTools.$inferInsert> = {}): CustomTool {
    const slug = overrides.slug ?? `tool_${next()}`;
    return db
        .insert(customTools)
        .values({
            userId: user.id,
            name: slug,
            slug,
            exposedName: slug,
            description: "A custom tool",
            inputSchema: { type: "object", properties: {} },
            code: "export default async function (args) { return { echo: args }; }",
            ...overrides,
        })
        .returning()
        .get();
}

/** Adds a server or custom tool to a machine or a project. */
export function assign(target: McpServer | CustomTool, scope: Machine | Project) {
    return db
        .insert(mcpAssignments)
        .values({
            userId: target.userId,
            mcpServerId: "endpointUrl" in target ? target.id : null,
            customToolId: "endpointUrl" in target ? null : target.id,
            machineId: "projectKey" in scope ? null : scope.id,
            projectId: "projectKey" in scope ? scope.id : null,
        })
        .returning()
        .get();
}

export function activity(): ActivityLog[] {
    return db.select().from(activityLogs).orderBy(asc(activityLogs.id)).all();
}

export const lastActivity = () => activity().at(-1)!;

interface SendOptions {
    method?: string;
    headers?: Record<string, string>;
    /** Sent as JSON, unless it is a string. */
    body?: unknown;
}

/** Sends a request through the application's HTTP entry point, as `device` when one is given. */
export async function send(device: Pick<Device, "authorization"> | null, path: string, options: SendOptions = {}): Promise<Response> {
    const headers = new Headers(options.headers);
    if (device) headers.set("authorization", device.authorization);

    const body = options.body === undefined || typeof options.body === "string" ? options.body : JSON.stringify(options.body);
    if (body !== undefined && !headers.has("content-type")) headers.set("content-type", "application/json");

    const request = new Request(`http://localhost:8000${path}`, {
        method: options.method ?? (body === undefined ? "GET" : "POST"),
        headers,
        body,
    });
    const response = await handleApiRequest(request, { clientIp: CLIENT_IP });
    if (!response) throw new Error(`Nothing answered ${path}`);
    return response;
}

export interface McpOptions {
    /** Path and query, `/mcp` by default. */
    path?: string;
    headers?: Record<string, string>;
    /** The `MCP-Protocol-Version` header. `null` sends none. */
    version?: string | null;
}

/** Posts one JSON-RPC request to the gateway as an MCP client of a version with `initialize` does. */
export function mcp(
    device: Pick<Device, "authorization"> | null,
    method: string,
    params?: unknown,
    options: McpOptions = {},
): Promise<Response> {
    const version = options.version === undefined ? "2025-11-25" : options.version;
    return send(device, options.path ?? "/mcp", {
        headers: {
            accept: "application/json, text/event-stream",
            ...(version === null ? {} : { "mcp-protocol-version": version }),
            ...options.headers,
        },
        body: { jsonrpc: "2.0", id: 1, method, ...(params === undefined ? {} : { params }) },
    });
}

const MODERN_META = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
};

/** Posts one JSON-RPC request the way a 2026-07-28 client does: version and capabilities in `_meta`, routing headers. */
export function modernMcp(
    device: Pick<Device, "authorization"> | null,
    method: string,
    params: Record<string, unknown> = {},
    options: McpOptions = {},
): Promise<Response> {
    return mcp(
        device,
        method,
        { _meta: MODERN_META, ...params },
        {
            ...options,
            version: "2026-07-28",
            headers: {
                "mcp-method": method,
                ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
                ...options.headers,
            },
        },
    );
}

// biome-ignore lint/suspicious/noExplicitAny: what the gateway answers is checked by the assertions on it
export type Json = any;

/** The result of a JSON-RPC request the gateway is expected to answer. */
export async function rpc(device: Device, method: string, params?: unknown, options?: McpOptions): Promise<Json> {
    const response = await mcp(device, method, params, options);
    const body = await response.json();
    expect({ status: response.status, error: body.error }).toEqual({ status: 200, error: undefined });
    return body.result;
}

/** Calls a tool and returns whether it failed, together with its text answer. */
export async function callTool(device: Device, name: string, args?: Record<string, unknown>, options?: McpOptions) {
    const result = await rpc(device, "tools/call", { name, ...(args === undefined ? {} : { arguments: args }) }, options);
    return { failed: result.isError === true, text: (result.content?.[0]?.text ?? "") as string, result };
}

export async function listedTools(device: Device, options?: McpOptions): Promise<Json[]> {
    return (await rpc(device, "tools/list", {}, options)).tools;
}

export async function listedToolNames(device: Device, options?: McpOptions): Promise<string[]> {
    return (await listedTools(device, options)).map((tool) => tool.name);
}

/**
 * Watches what the gateway asks of tool sync and the upstream session pool, and keeps tool sync from
 * reaching for servers that do not exist. Returns the spies. Undo with `mock.restore()` after each test.
 */
export function watchExecutionCore() {
    return {
        scheduleSync: spyOn(sync, "scheduleSync").mockImplementation(() => {}),
        syncTools: spyOn(sync, "syncTools").mockImplementation(async () => ({ status: "ok", toolCount: 3, error: null })),
        syncLinkedServers: spyOn(sync, "syncLinkedServers"),
        evictServer: spyOn(sessionPool, "evictServer"),
        evictServersUsingCredential: spyOn(sessionPool, "evictServersUsingCredential"),
    };
}

/** Has the upstream session pool answer `get_issue` calls itself, and returns the spy that saw them. */
export function stubUpstreamCalls() {
    return spyOn(sessionPool, "callTool").mockImplementation(async (_server, _upstreamName, args) => ({
        content: [{ type: "text", text: `Issue ${args?.issue_id ?? "NONE"} OK` }],
        isError: false,
    }));
}

/** A real MCP server on a local port with one tool, `get_issue`. */
export function startUpstream() {
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        async fetch(request) {
            const mcpServer = new Server({ name: "mock-gw-upstream", version: "1.0.0" }, { capabilities: { tools: {} } });
            mcpServer.setRequestHandler("tools/list", async () => ({
                tools: [
                    {
                        name: "get_issue",
                        description: "Fetch issue details",
                        inputSchema: { type: "object", properties: { issue_id: { type: "string" } } },
                    },
                ],
            }));
            mcpServer.setRequestHandler("tools/call", async ({ params }) => ({
                content: [{ type: "text", text: `Issue ${params.arguments?.issue_id ?? "NONE"} OK` }],
            }));

            const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
            await mcpServer.connect(transport);
            return transport.handleRequest(request);
        },
    });
    return { url: `http://127.0.0.1:${server.port}/mcp`, stop: () => server.stop(true) };
}
