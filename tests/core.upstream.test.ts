import { describe, expect, test } from "bun:test";
import { createMcpHandler, Server } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { activityLogs, db, mcpServers, mcpTools } from "../src/server/db";
import { setEnv } from "../src/server/env";
import { executeUpstreamTool, ToolExecutionError } from "../src/server/execution";
import { FORBIDDEN_CUSTOM_HEADERS, sessionPool, UpstreamMcpError } from "../src/server/upstream/client";
import { handleClientMetadata } from "../src/server/upstream/oauth";
import { syncTools } from "../src/server/upstream/sync";
import { createUser } from "./helpers";
import {
    allowPrivateUpstreams,
    coreEnv,
    createCredential,
    createServer,
    reloadServer,
    serve,
    setUpCoreTests,
    startUpstream,
} from "./helpers.core";

setUpCoreTests();

const toolsOf = (serverId: number) => db.select().from(mcpTools).where(eq(mcpTools.mcpServerId, serverId)).all();

async function rejection(work: Promise<unknown>): Promise<UpstreamMcpError> {
    const error = await work.then(
        () => null,
        (thrown) => thrown,
    );
    expect(error).toBeInstanceOf(UpstreamMcpError);
    return error;
}

describe("syncing and calling an upstream MCP server", () => {
    test("syncs tools with a custom auth header and runs one with its arguments untouched", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream({ authorize: (request) => request.headers.get("x-api-key") === "Token my-secret-header-val" });
        const user = await createUser();
        const credential = createCredential(user, "my-secret-header-val");
        const server = createServer(user, {
            slug: "mock",
            endpointUrl: upstream.url,
            authMode: "custom_header",
            credentialId: credential.id,
            authInjectionConfig: { headerName: "X-API-Key", scheme: "Token" },
        });

        expect(await syncTools(server.id)).toEqual({ status: "ok", toolCount: 2, error: null });

        const synced = reloadServer(server);
        expect(synced.syncStatus).toBe("ok");
        expect(synced.detectedProtocolVersion).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(synced.lastSyncError).toBeNull();
        expect(synced.lastSyncedAt).not.toBeNull();

        const tools = toolsOf(server.id);
        expect(tools).toHaveLength(2);
        for (const tool of tools) expect(tool.exposedName.length).toBeLessThanOrEqual(40);
        const echo = tools.find((tool) => tool.upstreamName === "echo-exact")!;
        expect(echo.exposedName).toBe("echo_exact");
        expect(echo.rawDefinition.annotations?.readOnlyHint).toBe(true);

        const output = await executeUpstreamTool(user, echo, { message: "  keep spaces  ", prefix: "" });
        expect(output.isError).toBe(false);
        expect(output.toolName).toBe("echo_exact");
        expect(output.serverSlug).toBe("mock");
        const text = (output.content as { text: string }[])[0]!.text;
        expect(JSON.parse(text)).toEqual({ message: "  keep spaces  ", prefix: "" });

        const log = db.select().from(activityLogs).all();
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({
            userId: user.id,
            source: "web_playground",
            agentSlug: "web-playground",
            mcpMethod: "tools/call",
            targetKind: "mcp_server",
            mcpServerId: server.id,
            serverSlug: "mock",
            toolName: "echo_exact",
            status: "ok",
        });
        expect(JSON.stringify(log)).not.toContain("my-secret-header-val");

        // Someone else's tool is not theirs to run, and arguments must fit the tool's schema.
        const stranger = await createUser();
        await expect(executeUpstreamTool(stranger, echo, { message: "hi" })).rejects.toBeInstanceOf(ToolExecutionError);
        await expect(executeUpstreamTool(user, echo, { prefix: "no message" })).rejects.toThrow("Argument validation failed");
    });

    test("syncs every page and calls a modern-only server with the configured credential", async () => {
        allowPrivateUpstreams();
        const methods: string[] = [];
        const handler = createMcpHandler(
            () => {
                const mcp = new Server({ name: "modern", version: "1" }, { capabilities: { tools: {} } });
                mcp.setRequestHandler("tools/list", ({ params }) =>
                    params?.cursor === "page-two"
                        ? { tools: [{ name: "second", inputSchema: { type: "object" } }] }
                        : { tools: [{ name: "first", inputSchema: { type: "object" } }], nextCursor: "page-two" },
                );
                mcp.setRequestHandler("tools/call", ({ params }) => ({ content: [{ type: "text", text: params.name }] }));
                return mcp;
            },
            { legacy: "reject" },
        );
        const upstream = serve((request) => {
            if (request.headers.get("authorization") !== "Bearer test-secret") return new Response(null, { status: 401 });
            methods.push(request.headers.get("mcp-method") ?? "missing");
            return handler.fetch(request);
        });
        const user = await createUser();
        const server = createServer(user, {
            endpointUrl: upstream.url,
            authMode: "bearer_token",
            credentialId: createCredential(user, "test-secret").id,
        });
        expect(await syncTools(server.id)).toEqual({ status: "ok", toolCount: 2, error: null });
        expect(reloadServer(server).detectedProtocolVersion).toBe("2026-07-28");
        expect(
            toolsOf(server.id)
                .map((t) => t.upstreamName)
                .sort(),
        ).toEqual(["first", "second"]);
        expect((await sessionPool.callTool(server, "second", {})).content).toEqual([{ type: "text", text: "second" }]);
        expect(methods).toEqual(["server/discover", "tools/list", "tools/list", "tools/call"]);
    });

    test("keeps one session per server until the server is evicted", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream();
        const user = await createUser();
        const server = createServer(user, { endpointUrl: upstream.url });

        await sessionPool.listTools(server);
        await sessionPool.callTool(server, "echo-exact", { message: "a" });
        expect(upstream.state.initializations).toBe(1);

        await sessionPool.evictServer(server.id);
        await sessionPool.listTools(server);
        expect(upstream.state.initializations).toBe(2);

        // A change to how the server is reached opens a new session as well.
        await sessionPool.listTools({ ...server, timeoutMs: 20_000 });
        expect(upstream.state.initializations).toBe(3);
    });

    test("a wrong query parameter secret does not leak into the sync error", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream({
            authorize: (request) => new URL(request.url).searchParams.get("api_key") === "expected-right-key",
            unauthorizedBody: (request) => `unauthorized: ${request.url}`,
        });
        const user = await createUser();
        const credential = createCredential(user, "super-secret-wrong-key-xyz");
        const server = createServer(user, {
            endpointUrl: upstream.url,
            authMode: "query_param",
            credentialId: credential.id,
            authInjectionConfig: { queryParam: "api_key" },
        });

        const outcome = await syncTools(server.id);
        expect(outcome.status).toBe("auth_required");

        const failed = reloadServer(server);
        expect(failed.syncStatus).toBe("auth_required");
        expect(failed.lastSyncError).toStartWith("Authentication required: ");
        expect(failed.lastSyncError).not.toContain("super-secret-wrong-key-xyz");
    });

    test("a secret the server echoes back is scrubbed from errors", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream({
            authorize: () => false,
            unauthorizedBody: (request) => `bad token ${request.headers.get("authorization")}`,
        });
        const user = await createUser();
        const credential = createCredential(user, "echoed-bearer-secret-123");
        const server = createServer(user, { endpointUrl: upstream.url, authMode: "bearer_token", credentialId: credential.id });

        const error = await rejection(sessionPool.callTool(server, "echo-exact", {}));
        expect(error.message).not.toContain("echoed-bearer-secret-123");
    });

    test("sends a bearer token, and the query parameter where the server wants one", async () => {
        allowPrivateUpstreams();
        const user = await createUser();

        const bearer = startUpstream({ authorize: (request) => request.headers.get("authorization") === "Bearer my-bearer-99" });
        const bearerServer = createServer(user, {
            endpointUrl: bearer.url,
            authMode: "bearer_token",
            credentialId: createCredential(user, "my-bearer-99").id,
        });
        expect((await syncTools(bearerServer.id)).status).toBe("ok");

        const query = startUpstream({ authorize: (request) => new URL(request.url).searchParams.get("key") === "q s&cret" });
        const queryServer = createServer(user, {
            endpointUrl: query.url,
            authMode: "query_param",
            credentialId: createCredential(user, "q s&cret").id,
            authInjectionConfig: { queryParam: "key", extraHeaders: { "X-Tenant": "acme" } },
        });
        expect((await syncTools(queryServer.id)).status).toBe("ok");
    });

    test("refuses configurations that would send a secret where it does not belong", async () => {
        allowPrivateUpstreams();
        const upstream = startUpstream();
        const user = await createUser();

        const noCredential = createServer(user, { endpointUrl: upstream.url, authMode: "bearer_token" });
        expect((await rejection(sessionPool.listTools(noCredential))).kind).toBe("auth_required");

        const scoped = createCredential(user, "scoped-secret", { allowedHosts: ["api.example.com"] });
        const wrongHost = createServer(user, { endpointUrl: upstream.url, authMode: "bearer_token", credentialId: scoped.id });
        const mismatch = await rejection(sessionPool.listTools(wrongHost));
        expect(mismatch.kind).toBe("invalid_config");
        expect(mismatch.message).toContain("allowed_hosts");

        for (const header of ["Host", "Mcp-Session-Id", "Mcp-Method", "Mcp-Name", "Authorization"]) {
            const server = createServer(user, {
                endpointUrl: upstream.url,
                authMode: "bearer_token",
                credentialId: createCredential(user, "another-secret").id,
                authInjectionConfig: { extraHeaders: { [header]: "x" } },
            });
            expect((await rejection(sessionPool.listTools(server))).kind).toBe("invalid_config");
        }
        expect(FORBIDDEN_CUSTOM_HEADERS).toEqual([
            "host",
            "content-length",
            "transfer-encoding",
            "connection",
            "accept",
            "mcp-session-id",
            "mcp-protocol-version",
            "mcp-method",
            "mcp-name",
        ]);

        const forbiddenAuthHeader = createServer(user, {
            endpointUrl: upstream.url,
            authMode: "custom_header",
            credentialId: createCredential(user, "another-secret").id,
            authInjectionConfig: { headerName: "Content-Length" },
        });
        expect((await rejection(sessionPool.listTools(forbiddenAuthHeader))).kind).toBe("invalid_config");
        expect(upstream.state.requests).toBe(0);
    });

    test("refuses private addresses unless they are allowed, and says so", async () => {
        const upstream = startUpstream();
        const user = await createUser();
        const server = createServer(user, { endpointUrl: upstream.url });

        const outcome = await syncTools(server.id);
        expect(outcome.status).toBe("error");
        expect(outcome.error).toStartWith("SSRF policy violation: ");
        expect(upstream.state.requests).toBe(0);

        setEnv(coreEnv({ allowPrivateUpstreamUrls: true }));
        const metadata = createServer(user, { endpointUrl: "http://169.254.169.254/latest/meta-data/" });
        expect((await rejection(sessionPool.listTools(metadata))).kind).toBe("ssrf");
    });

    test("times out a server that does not answer, within the server's own limit", async () => {
        allowPrivateUpstreams();
        const silent = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => {}) });
        try {
            const user = await createUser();
            const server = createServer(user, { endpointUrl: `http://127.0.0.1:${silent.port}/mcp`, timeoutMs: 100 });

            const started = Date.now();
            const error = await rejection(sessionPool.listTools(server));
            expect(error.kind).toBe("timeout");
            expect(error.message).toBe("Upstream MCP request timed out after 100 ms");
            // A timeout below one second is raised to one second.
            expect(Date.now() - started).toBeGreaterThanOrEqual(900);
            expect(Date.now() - started).toBeLessThan(4000);
        } finally {
            silent.stop(true);
        }
    });

    test("reports an unreachable server without its query string", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const credential = createCredential(user, "query-secret-never-shown");
        const server = createServer(user, {
            endpointUrl: "http://127.0.0.1:1/mcp",
            authMode: "query_param",
            credentialId: credential.id,
            authInjectionConfig: { queryParam: "api_key" },
        });

        const outcome = await syncTools(server.id);
        expect(outcome.status).toBe("error");
        expect(outcome.error).toStartWith("Upstream MCP error: ");
        expect(outcome.error).not.toContain("query-secret-never-shown");
        expect(db.select().from(mcpServers).where(eq(mcpServers.id, server.id)).get()!.lastSyncError).toBe(outcome.error);
    });
});

describe("OAuth client metadata document", () => {
    test("is missing while APP_URL is local, and served once it is public HTTPS", async () => {
        const request = new Request("http://localhost:8000/.well-known/mcp-client-metadata.json");
        expect(handleClientMetadata(request).status).toBe(404);

        setEnv(coreEnv({ appUrl: "https://mcp.example.com" }));
        const response = handleClientMetadata(request);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            client_id: "https://mcp.example.com/.well-known/mcp-client-metadata.json",
            application_type: "web",
            redirect_uris: ["https://mcp.example.com/mcp-servers/oauth/callback"],
            token_endpoint_auth_method: "none",
        });
    });
});
