import { STATUS_CODES } from "node:http";
import type { CallToolRequestParams, CallToolResult, Client } from "@modelcontextprotocol/client";
import { z } from "zod";
import { connectGateway, REQUEST_TIMEOUT_MS } from "./gateway";
import { BRIDGE_NAME, BRIDGE_VERSION, describeError, type ToolDefinition } from "./mcp";
import type { Options } from "./options";

export class RemoteError extends Error {
    constructor(
        message: string,
        readonly status?: number,
    ) {
        super(message);
    }
}

/** How to launch one local MCP server, as defined in the web UI for this machine. */
export interface LocalServerLaunch {
    id: number;
    slug: string;
    toolPrefix: string;
    name: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string | null;
    timeoutMs: number;
    /** The remote must learn neither this server's tools nor its calls. */
    localOnly: boolean;
    agentHint?: string;
    offerPrompts: boolean;
    offerResources: boolean;
}

/** The remote's verdict on one call to a local tool. */
export type Authorization =
    { allowed: true; callId: number; serverId: number; upstreamName: string; timeoutMs: number } | { allowed: false; reason: string };

/** What happened when the bridge ran an authorized call, for the remote's activity log. */
export interface Outcome {
    status: "ok" | "error" | "timeout";
    durationMs: number;
    responseBytes: number;
    isError: boolean;
    error: string | null;
}

const id = z.number().int().nonnegative();

const AssignedServersSchema = z.object({
    servers: z.array(
        z.object({
            id,
            slug: z.string(),
            tool_prefix: z.string().default(""),
            name: z.string(),
            command: z.string(),
            args: z.array(z.string()).default([]),
            env: z.record(z.string(), z.string()).default({}),
            cwd: z.string().nullish(),
            timeout_ms: id,
            local_only: z.boolean().default(false),
            agent_hint: z.string().nullish(),
            offer_prompts: z.boolean().default(false),
            offer_resources: z.boolean().default(false),
        }),
    ),
});

const VerdictSchema = z.object({
    allowed: z.boolean(),
    reason: z.string().nullish(),
    call_id: id.nullish(),
    server_id: id.nullish(),
    upstream_name: z.string().nullish(),
    timeout_ms: id.nullish(),
});

/** The mcp-manager instance this bridge belongs to, reached with the machine's token. */
export class Remote {
    private constructor(
        private readonly baseUrl: string,
        private readonly headers: Record<string, string>,
        readonly gateway: Client,
    ) {}

    static async connect(options: Options): Promise<Remote> {
        const headers = identityHeaders(options);
        try {
            return new Remote(options.url, headers, await connectGateway(options.url, headers));
        } catch (error) {
            throw new RemoteError(`could not connect to the gateway at ${options.url}: ${describeError(error)}`);
        }
    }

    async close(): Promise<void> {
        await this.gateway.close();
    }

    async listTools(): Promise<ToolDefinition[]> {
        try {
            return (await this.gateway.listTools({}, { timeout: REQUEST_TIMEOUT_MS, cacheMode: "refresh" })).tools;
        } catch (error) {
            throw new RemoteError(`the gateway could not list tools: ${describeError(error)}`);
        }
    }

    async callTool(call: CallToolRequestParams, signal?: AbortSignal): Promise<CallToolResult> {
        try {
            return await this.gateway.callTool(call, { timeout: REQUEST_TIMEOUT_MS, signal });
        } catch (error) {
            throw new RemoteError(`the gateway could not run the tool: ${describeError(error)}`);
        }
    }

    /** Older gateways do not serve the change indicator, or when temporary access ends. */
    async revision(): Promise<{ revision: string; accessEndsInMs: number | null } | null> {
        try {
            const result = await this.send(
                "GET",
                "/bridge/revision",
                undefined,
                z.object({ revision: z.string(), access_ends_in_ms: z.number().nonnegative().nullish() }),
            );
            return { revision: result.revision, accessEndsInMs: result.access_ends_in_ms ?? null };
        } catch (error) {
            if (error instanceof RemoteError && error.status === 404) return null;
            throw error;
        }
    }

    async identity() {
        try {
            return await this.send(
                "GET",
                "/bridge/whoami",
                undefined,
                z.object({
                    machine: z.string(),
                    agent: z.string(),
                    project: z.string().nullable(),
                }),
            );
        } catch (error) {
            if (error instanceof RemoteError && error.status === 404) return null;
            throw error;
        }
    }

    async localServers(): Promise<LocalServerLaunch[]> {
        const assigned = await this.send("GET", "/bridge/servers", undefined, AssignedServersSchema);

        return assigned.servers.map((server) => ({
            id: server.id,
            slug: server.slug,
            toolPrefix: server.tool_prefix,
            name: server.name,
            command: server.command,
            args: server.args,
            env: server.env,
            cwd: server.cwd ?? null,
            timeoutMs: server.timeout_ms,
            localOnly: server.local_only,
            agentHint: server.agent_hint ?? undefined,
            offerPrompts: server.offer_prompts,
            offerResources: server.offer_resources,
        }));
    }

    async reportTools(serverId: number, tools: ToolDefinition[], protocolVersion: string | null): Promise<void> {
        await this.send("PUT", `/bridge/servers/${serverId}/tools`, { tools, protocol_version: protocolVersion });
    }

    async reportStartFailure(serverId: number, error: string): Promise<void> {
        await this.send("PUT", `/bridge/servers/${serverId}/tools`, { error });
    }

    async authorize(tool: string, args: Record<string, unknown> | undefined): Promise<Authorization> {
        const verdict = await this.send("POST", "/bridge/tool-calls", { tool, arguments: args ?? null }, VerdictSchema);

        if (!verdict.allowed) return { allowed: false, reason: verdict.reason ?? "Denied by policy." };
        if (verdict.call_id == null || verdict.server_id == null || verdict.upstream_name == null) {
            throw new RemoteError("the gateway returned an incomplete authorization");
        }

        return {
            allowed: true,
            callId: verdict.call_id,
            serverId: verdict.server_id,
            upstreamName: verdict.upstream_name,
            timeoutMs: verdict.timeout_ms ?? 30_000,
        };
    }

    async complete(callId: number, outcome: Outcome): Promise<void> {
        await this.send("PATCH", `/bridge/tool-calls/${callId}`, {
            status: outcome.status,
            duration_ms: outcome.durationMs,
            response_bytes: outcome.responseBytes,
            is_error: outcome.isError,
            error: outcome.error,
        });
    }

    private async send(method: string, path: string, body?: unknown): Promise<void>;
    private async send<T>(method: string, path: string, body: unknown, schema: z.ZodType<T>): Promise<T>;
    private async send<T>(method: string, path: string, body?: unknown, schema?: z.ZodType<T>): Promise<T | undefined> {
        let response: Response;
        try {
            response = await fetch(`${this.baseUrl}${path}`, {
                method,
                headers: body === undefined ? this.headers : { ...this.headers, "content-type": "application/json" },
                body: body === undefined ? undefined : JSON.stringify(body),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch (error) {
            throw new RemoteError(`could not reach ${this.baseUrl}: ${describeError(error)}`);
        }

        if (!response.ok) {
            const rejection = await response.json().catch(() => null);
            const detail = [rejection?.error, rejection?.message].find((value) => typeof value === "string") ?? "request rejected";
            const status = [response.status, STATUS_CODES[response.status]].filter(Boolean).join(" ");
            throw new RemoteError(`${this.baseUrl} answered ${status}: ${detail}`, response.status);
        }

        if (!schema) {
            await response.body?.cancel();
            return undefined;
        }
        try {
            return schema.parse(await response.json());
        } catch (error) {
            const detail = error instanceof z.ZodError ? z.prettifyError(error) : describeError(error);
            throw new RemoteError(`unexpected response from ${this.baseUrl}: ${detail}`);
        }
    }
}

/** Headers the remote uses to resolve this bridge's machine, agent and project on every request. */
export function identityHeaders(options: Options): Record<string, string> {
    if (!isHeaderValue(options.token)) {
        throw new RemoteError("the machine token contains invalid characters");
    }

    const headers: Record<string, string> = {
        authorization: `Bearer ${options.token}`,
        "user-agent": `${BRIDGE_NAME}/${BRIDGE_VERSION}`,
        "x-mcp-bridge": BRIDGE_VERSION,
    };

    const optional = {
        "x-mcp-agent": options.agent,
        "x-mcp-project": options.project,
        "x-mcp-project-path": options.projectPath,
    };
    for (const [name, value] of Object.entries(optional)) {
        // A workspace path with non-ASCII characters is only a display hint, so it is skipped rather than fatal.
        if (value && isHeaderValue(value)) headers[name] = value;
    }

    return headers;
}

function isHeaderValue(value: string): boolean {
    return /^[\t\x20-\x7e]*$/.test(value);
}
