import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import type { Server } from "bun";
import { sessionUser } from "./auth/session";
import { handleSso } from "./auth/sso";
import { handleBridgeApi } from "./bridge-api/http";
import { db } from "./db";
import { env } from "./env";
import { handleMcp } from "./gateway/http";
import { clientIp, MAX_REQUEST_BYTES, type RequestInfo } from "./request";
import { appRouter } from "./router";
import { handleActivityExport } from "./routers/activity";
import type { Context } from "./trpc";
import { handleUploadPut } from "./uploads/service";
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

type ApiHandler = (request: Request, info: RequestInfo, params: Record<string, string | undefined>) => Response | Promise<Response>;

/** Every API path, in the pattern syntax Bun.serve and URLPattern share. Every other path is the web UI. */
const apiRoutes: Record<string, ApiHandler> = {
    "/up": () => {
        try {
            db.$client.query("SELECT 1 FROM users LIMIT 1").get();
            return new Response("ok");
        } catch {
            return new Response("Database unavailable", { status: 503 });
        }
    },
    "/trpc/*": handleTrpc,
    "/activity/export": handleActivityExport,
    "/mcp": handleMcp,
    "/bridge/*": (request, info, params) => handleBridgeApi(request, info, params[0]!),
    "/uploads/:publicId": (request, info, params) => handleUploadPut(request, info, params.publicId!),
    "/auth/:provider/:action": (request, info, params) => handleSso(request, info, params.provider!, params.action!),
    "/mcp-servers/oauth/callback": handleOAuthCallback,
    "/.well-known/mcp-client-metadata.json": handleClientMetadata,
};

const apiPatterns = Object.entries(apiRoutes).map(([pathname, handle]) => ({ pattern: new URLPattern({ pathname }), handle }));

/**
 * Answers every request that is not the web UI's own pages and assets, or returns null for those.
 * Tests call this directly, without a listening server.
 */
export async function handleApiRequest(request: Request, info: RequestInfo): Promise<Response | null> {
    // Empty segments are ignored, so a carelessly joined URL such as `/bridge//servers` or `/bridge/servers/` still reaches its handler.
    const pathname = `/${new URL(request.url).pathname.split("/").filter(Boolean).join("/")}`;

    for (const { pattern, handle } of apiPatterns) {
        const match = pattern.exec({ pathname });
        if (match) return handle(request, info, match.pathname.groups);
    }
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
            ...Object.fromEntries(Object.keys(apiRoutes).map((path) => [path, api])),
            "/*": webApp,
        },
    });
}
