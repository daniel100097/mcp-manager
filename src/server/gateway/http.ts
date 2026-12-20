import { env } from "../env";
import { json, type RequestInfo } from "../request";
import { catalogFor } from "./catalog";
import { authenticateMachineToken, buildGatewayContext, checkTokenRateLimit } from "./context";
import { PER_REQUEST_VERSION, serveStatelessMcp } from "./protocol";
import { callTool, gatewayInstructions, listTools } from "./tools";

/** Strictly above the longest tool timeout, so a tool that times out still gets its clean MCP error. */
const REQUEST_TIMEOUT_MS = 90_000;

function methodNotAllowed(): Response {
    return json(
        { error: "This unified MCP gateway runs in stateless Streamable HTTP mode. Send JSON-RPC requests via POST /mcp." },
        { status: 405, headers: { allow: "POST" } },
    );
}

function withTimeout(response: Promise<Response>): Promise<Response> {
    let timer: ReturnType<typeof setTimeout>;
    const timedOut = new Promise<Response>((resolve) => {
        timer = setTimeout(() => resolve(new Response("Service Unavailable", { status: 503 })), REQUEST_TIMEOUT_MS);
    });
    return Promise.race([response, timedOut]).finally(() => clearTimeout(timer));
}

/** Handles every request to `/mcp`: the stateless Streamable HTTP MCP endpoint agents connect to. */
export async function handleMcp(request: Request, info: RequestInfo): Promise<Response> {
    if (request.method !== "POST") return methodNotAllowed();

    const authenticated = authenticateMachineToken(request);
    if (authenticated instanceof Response) return authenticated;
    const limited = await checkTokenRateLimit(authenticated.token);
    if (limited) return limited;

    if (env().mcpRequire2026 && request.headers.get("mcp-protocol-version") !== PER_REQUEST_VERSION) {
        return json({ error: `This gateway requires MCP-Protocol-Version: ${PER_REQUEST_VERSION}.` }, { status: 400 });
    }

    const gateway = await buildGatewayContext(request, info, authenticated);
    if (gateway instanceof Response) return gateway;

    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]);
    return withTimeout(
        serveStatelessMcp(request, {
            catalog: () => catalogFor(gateway, signal),
            instructions: () => gatewayInstructions(gateway),
            listTools: () => listTools(gateway),
            callTool: (name, args, sdkSignal) => callTool(gateway, name, args, AbortSignal.any([signal, sdkSignal])),
        }),
    );
}
