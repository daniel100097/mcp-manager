import { expect, spyOn } from "bun:test";
import { TRPCError } from "@trpc/server";
import { ZodError } from "zod";
import { encrypt } from "../src/server/crypto";
import {
    type Credential,
    type CustomTool,
    credentials,
    customTools,
    db,
    type Machine,
    type McpServer,
    type McpTool,
    machineTokens,
    mcpAssignments,
    mcpServers,
    mcpTools,
    type Project,
    type User,
} from "../src/server/db";
import { sealPayload } from "../src/server/domain/credentials";
import { generateMachineToken } from "../src/server/domain/tokens";
import * as execution from "../src/server/execution";
import { FieldError } from "../src/server/trpc";
import { sessionPool } from "../src/server/upstream/client";
import * as oauth from "../src/server/upstream/oauth";
import * as ssrf from "../src/server/upstream/ssrf";
import * as sync from "../src/server/upstream/sync";

let sequence = 0;
const next = () => ++sequence;

/**
 * An id no other test's user has. Rate limits are counted per user id in memory, and every test starts
 * numbering its users at 1, so a test that exhausts a limit must not do so as user 1.
 */
export const unusedUserId = () => 1_000_000 + next();

/** The error a call is refused with. */
export async function failure(call: Promise<unknown>): Promise<TRPCError> {
    try {
        await call;
    } catch (error) {
        if (error instanceof TRPCError) return error;
        throw error;
    }
    throw new Error("Expected the call to be refused, but it went through.");
}

/** The input fields a refused call blames, as forms show them. */
export async function invalidFields(call: Promise<unknown>): Promise<string[]> {
    const error = await failure(call);
    expect(error.code).toBe("BAD_REQUEST");
    if (error.cause instanceof FieldError) return [error.cause.field];
    if (error.cause instanceof ZodError) return error.cause.issues.map((issue) => issue.path.join("."));
    return [];
}

/** Expects the call to be refused because of `field`, and returns the message shown beside it. */
export async function expectInvalid(call: Promise<unknown>, field: string): Promise<string> {
    const refused = call.catch((error) => Promise.reject(error));
    expect(await invalidFields(refused)).toContain(field);
    return (await failure(refused)).message;
}

/** Records owned by someone else must look exactly like records that do not exist. */
export async function expectNotFound(call: Promise<unknown>): Promise<void> {
    expect((await failure(call)).code).toBe("NOT_FOUND");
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
        endpointUrl: "",
        transportMode: "local_stdio",
        localConfig: { command: "notes-mcp", args: [] },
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
            rawDefinition: { name: upstreamName, description: "A tool", inputSchema: { type: "object" } },
            lastSeenAt: new Date(),
            ...overrides,
        })
        .returning()
        .get();
}

export function createCredential(
    user: User,
    options: { name?: string; secret?: string; allowedHosts?: string[]; kind?: "static_secret" | "oauth2" } = {},
): Credential {
    const name = options.name ?? `Credential ${next()}`;
    const kind = options.kind ?? "static_secret";
    return db
        .insert(credentials)
        .values({
            userId: user.id,
            name,
            slug: name.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
            kind,
            allowedHosts: options.allowedHosts ?? [],
            secretPayload: sealPayload(
                kind === "oauth2"
                    ? { type: "oauth2", stored: null }
                    : { type: "static_secret", value: options.secret ?? "secret-test-value" },
            ),
            oauthStatus: kind === "oauth2" ? "connected" : null,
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
            code: "export default async function () { return 1; }",
            ...overrides,
        })
        .returning()
        .get();
}

/** Adds a server or custom tool to a machine or a project, without the rules the router applies. */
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
            secret: encrypt(generated.plaintext),
            ...overrides,
        })
        .returning()
        .get();
    return { token, plaintext: generated.plaintext };
}

/**
 * Stands in for the parts the app API calls into but does not own: outbound URL checks, tool sync, tool
 * naming, the upstream session pool, OAuth and tool execution. Returns the spies, to assert how they were
 * called. Undo with `mock.restore()` after each test.
 */
export function stubExecutionCore() {
    return {
        validateOutboundUrl: spyOn(ssrf, "validateOutboundUrl").mockImplementation((raw) => {
            const url = URL.canParse(raw) ? new URL(raw) : null;
            if (url?.protocol !== "https:" || url.hostname === "localhost") {
                return { ok: false, message: "This URL is not allowed." };
            }
            return { ok: true, url };
        }),
        publicHttpsBaseUrl: spyOn(ssrf, "publicHttpsBaseUrl").mockImplementation(() => null),
        scheduleSync: spyOn(sync, "scheduleSync").mockImplementation(() => {}),
        syncTools: spyOn(sync, "syncTools").mockImplementation(async () => ({ status: "ok", toolCount: 2, error: null })),
        refreshToolNames: spyOn(sync, "refreshToolNames").mockImplementation(() => {}),
        syncLinkedServers: spyOn(sync, "syncLinkedServers").mockImplementation(() => {}),
        linkSharedServer: spyOn(sync, "linkSharedServer").mockImplementation((user, source) =>
            createServer(user, {
                name: source.name,
                slug: `${source.slug}_linked`,
                endpointUrl: "",
                linkedServerId: source.id,
            }),
        ),
        evictServer: spyOn(sessionPool, "evictServer").mockImplementation(async () => {}),
        evictServersUsingCredential: spyOn(sessionPool, "evictServersUsingCredential").mockImplementation(async () => {}),
        startOAuthFlow: spyOn(oauth, "startOAuthFlow").mockImplementation(async () => "https://provider.example.com/authorize?state=abc"),
        rejectExternalSchemaRefs: spyOn(execution, "rejectExternalSchemaRefs").mockImplementation((schema) =>
            JSON.stringify(schema).includes('"$ref":"https://') ? "External `$ref` is not allowed." : null,
        ),
        executeUpstreamTool: spyOn(execution, "executeUpstreamTool").mockImplementation(async (_user, tool, args) => ({
            toolName: tool.exposedName,
            serverSlug: "server",
            isError: false,
            durationMs: 1,
            content: [{ type: "text", text: JSON.stringify(args) }],
            structuredContent: null,
            consoleOutput: null,
        })),
        executeCustomToolAction: spyOn(execution, "executeCustomToolAction").mockImplementation(async (_user, tool, args) => ({
            toolName: tool.exposedName,
            serverSlug: null,
            isError: false,
            durationMs: 1,
            content: [{ type: "text", text: JSON.stringify(args) }],
            structuredContent: args,
            consoleOutput: null,
        })),
    };
}
