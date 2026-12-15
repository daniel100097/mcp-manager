import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Server } from "bun";
import { sessionUser } from "./auth/session";
import { handleSso } from "./auth/sso";
import { handleBridgeApi } from "./bridge-api/http";
import { env } from "./env";
import { handleMcp } from "./gateway/http";
import { clientIp, MAX_REQUEST_BYTES, type RequestInfo } from "./request";
import { appRouter } from "./router";
import type { Context } from "./trpc";
import { handleUploadPut, handleWebUpload } from "./uploads/service";
import { handleClientMetadata, handleOAuthCallback } from "./upstream/oauth";

/** Browsers send `Origin` on cross-site requests, so a state-changing call from another site is refused. */
function isCrossSite(request: Request): boolean {
    const origin = request.headers.get("origin");
    return origin !== null && origin !== new URL(env().appUrl).origin && origin !== new URL(request.url).origin;
}

async function handleTrpc(request: Request, info: RequestInfo): Promise<Response> {
    if (request.method !== "GET" && isCrossSite(request)) {
        return new Response("Cross-site request refused.", { status: 403 });
    }

    const responseHeaders = new Headers();
    const response = await fetchRequestHandler({
        endpoint: "/trpc",
        req: request,
        router: appRouter,
        createContext: async (): Promise<Context> => ({
            request,
            responseHeaders,
            user: await sessionUser(request),
            clientIp: info.clientIp,
        }),
        onError({ error, path }) {
            if (error.code === "INTERNAL_SERVER_ERROR") console.error(`tRPC ${path ?? ""} failed:`, error.cause ?? error);
        },
    });

    for (const [name, value] of responseHeaders) response.headers.append(name, value);
    response.headers.set("cache-control", "no-store");
    return response;
}

/**
 * Answers every request that is not the web UI's own pages and assets, or returns null for those.
 * Tests call this directly, without a listening server.
 */
export async function handleApiRequest(request: Request, info: RequestInfo): Promise<Response | null> {
    const { pathname } = new URL(request.url);
    const segments = pathname.split("/").filter(Boolean);

    if (pathname === "/up") return new Response("ok");
    if (segments[0] === "trpc") return handleTrpc(request, info);
    if (pathname === "/mcp") return handleMcp(request, info);
    if (segments[0] === "bridge") return handleBridgeApi(request, info, segments.slice(1).join("/"));
    if (segments[0] === "uploads" && segments.length === 2) return handleUploadPut(request, info, segments[1]!);
    if (pathname === "/tool-executions/uploads") return handleWebUpload(request, info);
    if (segments[0] === "auth" && segments.length === 3) return handleSso(request, info, segments[1]!, segments[2]!);
    if (pathname === "/mcp-servers/oauth/callback") return handleOAuthCallback(request, info);
    if (pathname === "/.well-known/mcp-client-metadata.json") return handleClientMetadata(request);

    return null;
}

/** Starts the HTTP server: the API, and the web UI for every other path. */
export function serve(webApp: Bun.HTMLBundle): Server<undefined> {
    const api = async (request: Request, server: Server<undefined>) => {
        const info = { clientIp: clientIp(request, server.requestIP(request)?.address) };
        try {
            return (await handleApiRequest(request, info)) ?? new Response("Not found", { status: 404 });
        } catch (error) {
            console.error(`${request.method} ${new URL(request.url).pathname} failed:`, error);
            return new Response("Internal server error", { status: 500 });
        }
    };

    return Bun.serve({
        hostname: env().host,
        port: env().port,
        // Tool calls and uploads may take minutes.
        idleTimeout: 255,
        maxRequestBodySize: MAX_REQUEST_BYTES,
        routes: {
            "/up": api,
            "/trpc/*": api,
            "/mcp": api,
            "/bridge/*": api,
            "/uploads/*": api,
            "/tool-executions/uploads": api,
            "/auth/:provider/:action": api,
            "/mcp-servers/oauth/callback": api,
            "/.well-known/mcp-client-metadata.json": api,
            "/*": webApp,
        },
    });
}
