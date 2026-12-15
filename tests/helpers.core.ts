import { afterEach, beforeEach } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { eq } from "drizzle-orm";
import { createSession } from "../src/server/auth/session";
import { allowLoopbackFetchForTests } from "../src/server/custom-tools/runtime";
import {
    type Credential,
    type CustomTool,
    credentials,
    customToolCredentials,
    customTools,
    db,
    type McpServer,
    mcpServers,
    type RawToolDefinition,
    type User,
} from "../src/server/db";
import { sealPayload } from "../src/server/domain/credentials";
import { type Env, setEnv } from "../src/server/env";
import { sessionPool } from "../src/server/upstream/client";
import { scheduledSyncsSettled } from "../src/server/upstream/sync";
import { testEnv } from "./setup";

let sequence = 0;
const next = () => ++sequence;

const stoppers: (() => void | Promise<void>)[] = [];
const usedServerIds = new Set<number>();

/** Uploads of these tests go to a directory of their own, which other test runs on this machine leave alone. */
const STORAGE_DIR = join(tmpdir(), `mcpm-core-tests-${process.pid}`);

export const coreEnv = (overrides: Partial<Env> = {}) => testEnv({ storageDir: STORAGE_DIR, ...overrides });

/**
 * Sets up and tears down what these tests share. Each test file calls it once: hooks registered by a
 * helper module itself would only apply to the first file that imports it.
 */
export function setUpCoreTests(): void {
    beforeEach(() => setEnv(coreEnv()));

    afterEach(async () => {
        await scheduledSyncsSettled();
        for (const id of usedServerIds) await sessionPool.evictServer(id);
        usedServerIds.clear();
        for (const stop of stoppers.splice(0)) await stop();
        allowLoopbackFetchForTests(false);
        rmSync(STORAGE_DIR, { recursive: true, force: true });
    });
}

/** Lets MCP servers (and, for custom tools, mock services) live on `http://127.0.0.1`. */
export function allowPrivateUpstreams(overrides: Partial<Env> = {}): void {
    setEnv(coreEnv({ allowPrivateUpstreamUrls: true, ...overrides }));
    allowLoopbackFetchForTests(true);
}

export function createCredential(user: User, secret: string, overrides: Partial<typeof credentials.$inferInsert> = {}): Credential {
    const n = next();
    return db
        .insert(credentials)
        .values({
            userId: user.id,
            name: `Credential ${n}`,
            slug: `credential-${n}`,
            kind: "static_secret",
            allowedHosts: [],
            secretPayload: sealPayload({ type: "static_secret", value: secret }),
            ...overrides,
        })
        .returning()
        .get();
}

export function createServer(user: User, overrides: Partial<typeof mcpServers.$inferInsert> = {}): McpServer {
    const n = next();
    const server = db
        .insert(mcpServers)
        .values({ userId: user.id, name: `Server ${n}`, slug: `server_${n}`, endpointUrl: "https://mcp.example.com/mcp", ...overrides })
        .returning()
        .get();
    usedServerIds.add(server.id);
    return server;
}

export const reloadServer = (server: McpServer) => db.select().from(mcpServers).where(eq(mcpServers.id, server.id)).get()!;

export function createCustomTool(user: User, overrides: Partial<typeof customTools.$inferInsert> = {}): CustomTool {
    const n = next();
    const slug = overrides.slug ?? `tool_${n}`;
    return db
        .insert(customTools)
        .values({
            userId: user.id,
            name: `Tool ${n}`,
            slug,
            exposedName: `custom__${slug}`,
            description: "A test tool",
            inputSchema: { type: "object", properties: {} },
            code: "export default async function () { return { ok: true }; }",
            allowedHosts: [],
            timeoutMs: 5000,
            memoryLimitMb: 16,
            ...overrides,
        })
        .returning()
        .get();
}

export function bindCredential(tool: CustomTool, credential: Credential, alias: string): void {
    db.insert(customToolCredentials).values({ userId: tool.userId, customToolId: tool.id, credentialId: credential.id, alias }).run();
}

/** A `Cookie` header that signs requests in as `user`. */
export async function sessionCookie(user: User): Promise<string> {
    return (await createSession(user.id)).split(";")[0]!;
}

/** Starts an HTTP server on a free loopback port. It is stopped after the test. */
export function serve(handler: (request: Request) => Response | Promise<Response>): { url: string; port: number } {
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 30, fetch: handler });
    stoppers.push(() => server.stop(true));
    return { url: `http://127.0.0.1:${server.port}`, port: server.port! };
}

export interface UpstreamOptions {
    tools?: RawToolDefinition[];
    /** Whether a request may reach the MCP server. Others get a 401. */
    authorize?: (request: Request) => boolean;
    /** What the 401 body says, e.g. to echo back what was sent. */
    unauthorizedBody?: (request: Request) => string;
}

export const ECHO_TOOLS: RawToolDefinition[] = [
    {
        name: "echo-exact",
        description: "Echoes raw arguments verbatim",
        inputSchema: {
            type: "object",
            properties: { message: { type: "string" }, prefix: { type: "string" } },
            required: ["message"],
        },
        annotations: { readOnlyHint: true },
    },
    {
        name: "search_all_project_issues_with_custom_fields_and_attachments",
        description: "Long tool name to test 40-char truncation",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
    },
];

/**
 * A real MCP server, built with the MCP SDK and served over Streamable HTTP. `echo-exact` returns its
 * arguments as JSON, `whoami` the `Authorization` header it was called with.
 */
export function startUpstream(options: UpstreamOptions = {}) {
    const state = { tools: options.tools ?? ECHO_TOOLS, initializations: 0, requests: 0 };

    const { url } = serve(async (request) => {
        state.requests++;
        if (request.method === "POST" && (await request.clone().text()).includes('"method":"initialize"')) state.initializations++;
        if (options.authorize && !options.authorize(request)) {
            return new Response(options.unauthorizedBody?.(request) ?? "unauthorized", { status: 401 });
        }

        const mcp = new Server({ name: "mock-upstream", version: "1.0.0" }, { capabilities: { tools: {} } });
        mcp.setRequestHandler("tools/list", () => ({ tools: state.tools as never }));
        mcp.setRequestHandler("tools/call", (call) => {
            const { name, arguments: args } = call.params;
            if (name === "echo-exact") return { content: [{ type: "text", text: JSON.stringify(args ?? {}) }] };
            if (name === "whoami") return { content: [{ type: "text", text: request.headers.get("authorization") ?? "" }] };
            return { content: [{ type: "text", text: "unknown tool" }], isError: true };
        });

        const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        await mcp.connect(transport);
        return transport.handleRequest(request);
    });

    return { url: `${url}/mcp`, state };
}
