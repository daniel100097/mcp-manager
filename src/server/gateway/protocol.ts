import {
    type CallToolResult,
    createMcpHandler,
    isInitializeRequest,
    isJSONRPCRequest,
    isJSONRPCResponse,
    isJsonContentType,
    isLegacyRequest,
    type JSONRPCMessage,
    type ListToolsResult,
    localhostAllowedHostnames,
    ProtocolError,
    ProtocolErrorCode,
    parseJSONRPCMessage,
    type RequestId,
    readRequestBody,
    Server,
    validateHostHeader,
    WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { version as appVersion } from "../../../package.json";
import { forwardToolResult } from "../domain/mcp";
import { env } from "../env";
import type { catalogFor } from "./catalog";

const SERVER_INFO = { name: "mcp-manager", version: appVersion };
export const PER_REQUEST_VERSION = "2026-07-28";
const HANDSHAKE_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export interface ToolDefinition {
    name: string;
    [key: string]: unknown;
}

export type ToolResult = CallToolResult;

export interface McpHandlers {
    catalog(): ReturnType<typeof catalogFor>;
    instructions(): string;
    listTools(): ToolDefinition[] | Promise<ToolDefinition[]>;
    callTool(name: string, args: Record<string, unknown> | undefined, signal: AbortSignal): Promise<ToolResult>;
}

export function internalError(message: string, cause: unknown): ProtocolError {
    console.error(`${message}:`, cause);
    return new ProtocolError(ProtocolErrorCode.InternalError, message);
}

const plain = (status: number, body: string) => new Response(body, { status });

function rpcError(id: RequestId | undefined, code: ProtocolErrorCode, message: string): Response {
    return Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { status: 400 });
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function refuseHostOrOrigin(request: Request): Response | null {
    const allowed = [...localhostAllowedHostnames(), new URL(env().appUrl).hostname];
    const host = validateHostHeader(request.headers.get("host") ?? new URL(request.url).host, allowed);
    if (!host.ok) return plain(403, "Forbidden: Host header is not allowed");
    if (request.headers.has("origin")) return plain(403, "Forbidden: Origin header is not allowed");
    return null;
}

function refuseMediaTypes(request: Request): Response | null {
    const accepted = (request.headers.get("accept") ?? "")
        .split(",")
        .map((range) => range.split(";"))
        .filter(([, ...parameters]) => !parameters.some((parameter) => /^\s*q\s*=\s*0(\.0{0,3})?\s*$/i.test(parameter)))
        .map(([essence]) => essence!.trim().toLowerCase());
    if (!accepted.includes("application/json") || !accepted.includes("text/event-stream")) {
        return plain(406, "Not Acceptable: Client must accept both application/json and text/event-stream");
    }

    if (!isJsonContentType(request.headers.get("content-type")))
        return plain(415, "Unsupported Media Type: Content-Type must be application/json");
    return null;
}

function gatewayServer(handlers: McpHandlers, message: JSONRPCMessage): Server {
    const catalog = isJSONRPCRequest(message) && !message.method.startsWith("tools/") ? handlers.catalog() : null;
    const server = new Server(SERVER_INFO, {
        capabilities: { tools: {}, ...catalog?.capabilities },
        instructions:
            isJSONRPCRequest(message) && (message.method === "initialize" || message.method === "server/discover")
                ? handlers.instructions()
                : undefined,
        supportedProtocolVersions: HANDSHAKE_VERSIONS,
    });
    catalog?.register(server);
    server.setRequestHandler("tools/list", async () => ({ tools: await handlers.listTools() }) as ListToolsResult);
    server.setRequestHandler("tools/call", async ({ params }, ctx) => {
        const result = await handlers.callTool(params.name, params.arguments, ctx.mcpReq.signal);
        return forwardToolResult(server, result);
    });
    return server;
}

export async function serveStatelessMcp(request: Request, handlers: McpHandlers): Promise<Response> {
    const refused = refuseHostOrOrigin(request) ?? refuseMediaTypes(request);
    if (refused) return refused;
    const body = await readRequestBody(request, MAX_BODY_BYTES);
    if (body.tooLarge) return plain(413, `Payload Too Large: request body exceeds ${MAX_BODY_BYTES} bytes`);

    let value: unknown;
    try {
        value = JSON.parse(body.text);
    } catch {
        return rpcError(undefined, ProtocolErrorCode.ParseError, "Parse error: invalid JSON");
    }

    let message: JSONRPCMessage;
    try {
        message = parseJSONRPCMessage(value);
    } catch {
        const id = isObject(value) && (typeof value.id === "string" || Number.isInteger(value.id)) ? (value.id as RequestId) : undefined;
        return rpcError(id, ProtocolErrorCode.InvalidRequest, "Invalid request: not a JSON-RPC 2.0 request, notification or response");
    }
    if (isJSONRPCResponse(message))
        return rpcError(undefined, ProtocolErrorCode.InvalidRequest, "stateless server does not accept JSON-RPC responses");

    if (env().mcpRequire2026 || !(await isLegacyRequest(request, message))) {
        const handler = createMcpHandler(() => gatewayServer(handlers, message), { legacy: "reject", maxSubscriptions: 0 });
        return handler.fetch(request, { parsedBody: message });
    }

    // The built-in legacy fallback streams SSE. Existing agents also read single JSON replies.
    const version = request.headers.get("mcp-protocol-version");
    if (isJSONRPCRequest(message) && isInitializeRequest(message)) {
        if (version && version !== message.params.protocolVersion)
            return rpcError(
                message.id,
                ProtocolErrorCode.InvalidRequest,
                "MCP-Protocol-Version does not match initialize params.protocolVersion",
            );
    } else if (version && !HANDSHAKE_VERSIONS.includes(version)) {
        return plain(400, `Bad Request: Unsupported MCP-Protocol-Version: ${version}`);
    }

    const server = gatewayServer(handlers, message);
    server.fallbackRequestHandler = async ({ method }) => {
        throw new ProtocolError(ProtocolErrorCode.MethodNotFound, method);
    };
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
        return await transport.handleRequest(request, { parsedBody: message });
    } finally {
        await server.close();
    }
}
