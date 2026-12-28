import { resolve } from "node:path";
import {
    type CallToolResult,
    CLIENT_CAPABILITIES_META_KEY,
    CLIENT_INFO_META_KEY,
    createMcpHandler,
    type ListToolsResult,
    PROTOCOL_VERSION_META_KEY,
    Server,
} from "@modelcontextprotocol/server";
import { exposedToolNames } from "../src/server/domain/naming";

export const ECHO_SERVER = `${import.meta.dir}/fixtures/bridge-echo-mcp.ts`;
export const BRIDGE_COMMAND = process.env.MCPM_BRIDGE_BINARY
    ? [resolve(process.env.MCPM_BRIDGE_BINARY)]
    : [process.execPath, `${import.meta.dir}/../src/bridge/main.ts`];
export const TOKEN = "mcpm_mt_bridge_test_token";

/** A local server as `GET /bridge/servers` describes it. */
export interface WireLaunch {
    id: number;
    slug: string;
    tool_prefix: string;
    name: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string | null;
    timeout_ms: number;
    local_only: boolean;
    offer_prompts?: boolean;
    offer_resources?: boolean;
    agent_hint?: string;
}

type Json = Record<string, unknown>;

const PER_REQUEST_VERSION = "2026-07-28";

/** The fixture server as an assigned local server; `ECHO_GREETING` stands in for the injected secret. */
export function echoLaunch(id: number, slug: string, overrides: Partial<WireLaunch> = {}): WireLaunch {
    return {
        id,
        slug,
        tool_prefix: "",
        name: "Echo",
        command: process.execPath,
        args: [ECHO_SERVER],
        env: { ECHO_GREETING: "hello from the vault" },
        cwd: null,
        timeout_ms: 30_000,
        local_only: false,
        ...overrides,
    };
}

/**
 * Stands in for an mcp-manager instance: `/mcp` and the four `/bridge/*` endpoints in the wire format of the
 * Rust app, with just enough policy to see what the bridge does.
 */
export class FakeRemote {
    /** What `GET /bridge/servers` answers with. */
    servers: WireLaunch[] = [];
    /** Tools of remote servers, which the gateway runs itself. */
    remoteTools: Json[] = [{ name: "remote_ping", description: "Ping", inputSchema: { type: "object" } }];
    /** Exposed names of local tools switched off on their server. */
    disabledTools = new Set<string>();
    /** Like `MCP_REQUIRE_2026`: the gateway turns away clients that start with the `initialize` handshake. */
    require2026 = false;
    instructions?: string;
    revision?: string;
    accessEndsInMs: number | null = null;
    catalog = false;
    catalogCalls: string[] = [];

    readonly requests: { method: string; path: string; headers: Headers; body: unknown }[] = [];
    readonly toolReports = new Map<number, Json>();
    readonly authorizations: { call_id: number; body: Json }[] = [];
    readonly outcomes = new Map<number, Json>();
    readonly gatewayCalls: Json[] = [];

    private readonly http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => this.handle(request) });
    readonly url = `http://127.0.0.1:${this.http.port}`;

    async stop(): Promise<void> {
        await this.http.stop(true);
    }

    requestsTo(path: string) {
        return this.requests.filter((request) => request.path === path);
    }

    /** The local tools the bridge reported, under their gateway names and with the marker bridges get. */
    private localTools(): { tool: Json; serverId: number; upstreamName: string }[] {
        const reported = this.servers.flatMap((server) =>
            ((this.toolReports.get(server.id)?.tools as Json[] | undefined) ?? []).map((tool) => ({ server, tool })),
        );
        const names = exposedToolNames(
            reported.map(({ server, tool }) => ({
                serverSlug: server.slug,
                toolPrefix: server.tool_prefix,
                upstreamName: tool.name as string,
            })),
            new Set(this.remoteTools.map((tool) => tool.name as string)),
        );

        return reported.map(({ server, tool }, i) => ({
            serverId: server.id,
            upstreamName: tool.name as string,
            tool: { ...tool, name: names[i], _meta: { "io.mcp-manager/local": { server_id: server.id, upstream_name: tool.name } } },
        }));
    }

    private async handle(request: Request): Promise<Response> {
        const { pathname } = new URL(request.url);
        const isMcp = pathname === "/mcp";
        const body = isMcp || request.method === "GET" ? undefined : await request.json();
        this.requests.push({ method: request.method, path: pathname, headers: request.headers, body });

        if (isMcp && request.method !== "POST") return Response.json({ error: "Send JSON-RPC requests via POST /mcp." }, { status: 405 });
        if (request.headers.get("authorization") !== `Bearer ${TOKEN}`) {
            return Response.json({ error: "Invalid machine token." }, { status: 401 });
        }
        if (!request.headers.get("x-mcp-agent")) return Response.json({ error: "Name the connecting agent." }, { status: 400 });

        if (isMcp) {
            const version = request.headers.get("mcp-protocol-version");
            if (this.require2026 && version !== PER_REQUEST_VERSION) {
                return Response.json({ error: `This gateway requires MCP-Protocol-Version: ${PER_REQUEST_VERSION}.` }, { status: 400 });
            }
            return this.gateway(request);
        }

        const segments = pathname.split("/").filter(Boolean);
        const route = `${request.method} /${segments.map((segment) => (/^\d+$/.test(segment) ? ":id" : segment)).join("/")}`;
        const id = Number(segments.find((segment) => /^\d+$/.test(segment)));

        switch (route) {
            case "GET /bridge/revision":
                return this.revision === undefined
                    ? new Response(null, { status: 404 })
                    : Response.json({ revision: this.revision, access_ends_in_ms: this.accessEndsInMs });
            case "GET /bridge/whoami":
                return Response.json({ machine: "Laptop", agent: "codex", project: "editor" });
            case "GET /bridge/servers":
                return Response.json({ servers: this.servers }, { headers: { "cache-control": "no-store" } });
            case "PUT /bridge/servers/:id/tools": {
                const server = this.servers.find((server) => server.id === id);
                if (!server || server.local_only) return Response.json({ message: "Not Found" }, { status: 404 });
                this.toolReports.set(id, body as Json);
                return Response.json({ tool_count: ((body as Json).tools as unknown[] | undefined)?.length ?? 0 });
            }
            case "POST /bridge/tool-calls": {
                const call = body as { tool: string };
                if (this.disabledTools.has(call.tool)) {
                    return Response.json({ allowed: false, reason: `Tool \`${call.tool}\` is disabled on its MCP server.` });
                }
                const local = this.localTools().find(({ tool }) => tool.name === call.tool);
                if (!local) return Response.json({ error: `\`${call.tool}\` does not run locally.` }, { status: 422 });

                const call_id = this.authorizations.length + 1;
                this.authorizations.push({ call_id, body: body as Json });
                const timeout_ms = this.servers.find((server) => server.id === local.serverId)?.timeout_ms;
                return Response.json({ allowed: true, call_id, server_id: local.serverId, upstream_name: local.upstreamName, timeout_ms });
            }
            case "PATCH /bridge/tool-calls/:id":
                if (!this.authorizations.some((call) => call.call_id === id))
                    return Response.json({ message: "Not Found" }, { status: 404 });
                this.outcomes.set(id, body as Json);
                return new Response(null, { status: 204 });
            default:
                return Response.json({ message: "Not Found" }, { status: 404 });
        }
    }

    private gatewayTools(request: Request): Json[] {
        return [...this.remoteTools, ...(request.headers.has("x-mcp-bridge") ? this.localTools().map(({ tool }) => tool) : [])];
    }

    /** Local tools never run here, so the gateway only answers for its own. */
    private gatewayCall(params: Json): Json {
        this.gatewayCalls.push(params);
        const tool = this.remoteTools.find((tool) => tool.name === params.name);
        if (!tool) return { content: [{ type: "text", text: "Tool not found or invalid tool name." }], isError: true };
        if (tool.name === "count") return { content: [], structuredContent: 3 };
        return { content: [{ type: "text", text: `pong from the gateway: ${JSON.stringify(params.arguments ?? {})}` }] };
    }

    private gateway(request: Request): Promise<Response> {
        const handler = createMcpHandler(
            () => {
                const server = new Server(
                    { name: "mcp-manager", version: "test" },
                    {
                        capabilities: { tools: {}, ...(this.catalog && { prompts: {}, resources: {} }) },
                        instructions: this.instructions,
                    },
                );
                if (this.catalog) {
                    server.setRequestHandler("prompts/list", async () => ({ prompts: [{ name: "guide" }] }));
                    server.setRequestHandler("prompts/get", async ({ params }) => {
                        this.catalogCalls.push(params.name);
                        return { messages: [{ role: "user", content: { type: "text", text: `Gateway ${params.arguments?.topic}` } }] };
                    });
                    server.setRequestHandler("resources/list", async () => ({ resources: [{ name: "Gateway", uri: "doc://gateway" }] }));
                    server.setRequestHandler("resources/templates/list", async () => ({
                        resourceTemplates: [{ name: "Docs", uriTemplate: "doc://gateway/{id}" }],
                    }));
                    server.setRequestHandler("resources/read", async ({ params }) => {
                        this.catalogCalls.push(params.uri);
                        return { contents: [{ uri: params.uri, text: "Gateway document" }] };
                    });
                }
                server.setRequestHandler("tools/list", async () => ({ tools: this.gatewayTools(request) }) as ListToolsResult);
                server.setRequestHandler("tools/call", async ({ params }) => {
                    const { _meta, ...call } = params;
                    const {
                        [PROTOCOL_VERSION_META_KEY]: _version,
                        [CLIENT_INFO_META_KEY]: _info,
                        [CLIENT_CAPABILITIES_META_KEY]: _caps,
                        ...meta
                    } = _meta ?? {};
                    return this.gatewayCall(Object.keys(meta).length ? { ...call, _meta: meta } : call) as CallToolResult;
                });
                return server;
            },
            { legacy: this.require2026 ? "reject" : "stateless" },
        );
        return handler.fetch(request);
    }
}

export function textOf(result: CallToolResult): string {
    const first = result.content[0];
    return first?.type === "text" ? first.text : "";
}

/** Polls until `probe` returns something, for effects the bridge does not wait for. */
export async function eventually<T>(probe: () => T | undefined | null | false, timeoutMs = 5_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
        const found = probe();
        if (found) return found;
        if (Date.now() > deadline) throw new Error("Timed out waiting for an expected effect.");
        await Bun.sleep(20);
    }
}

export function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}
