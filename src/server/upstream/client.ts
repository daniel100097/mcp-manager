import { AsyncLocalStorage } from "node:async_hooks";
import {
    type CallToolResult,
    Client,
    ProtocolError,
    ProtocolErrorCode,
    SdkHttpError,
    StreamableHTTPClientTransport,
    UnauthorizedError,
} from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { version as appVersion } from "../../../package.json";
import { redactSecrets } from "../audit";
import { sha256Hex } from "../crypto";
import { type CatalogEntries, type Credential, credentials, db, type McpServer, mcpServers, type RawToolDefinition } from "../db";
import { staticSecretValue } from "../domain/credentials";
import { env } from "../env";
import { oauthAccessToken } from "./oauth";
import { httpsUrlOnAllowlist, OutboundTimeoutError, SsrfError, safeFetch, stripUrlQueryParams, validateOutboundUrl } from "./ssrf";

/** Header names a user may not set as a custom auth header or extra header. */
export const FORBIDDEN_CUSTOM_HEADERS: string[] = [
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
    "accept",
    "mcp-session-id",
    "mcp-protocol-version",
    "mcp-method",
    "mcp-name",
];

export type UpstreamErrorKind = "cancelled" | "ssrf" | "auth_required" | "invalid_config" | "timeout" | "transport" | "internal";

/** A failed upstream call. Its message never contains the server's secrets or URL query. */
export class UpstreamMcpError extends Error {
    constructor(
        public readonly kind: UpstreamErrorKind,
        message: string,
    ) {
        super(message);
    }

    get isAuthRequired(): boolean {
        return this.kind === "auth_required";
    }
}

/** Upstream errors worded as agents and the activity log have always seen them. */
export const upstreamError = {
    ssrf: (reason: string) => new UpstreamMcpError("ssrf", `SSRF policy violation: ${reason}`),
    authRequired: (reason: string) => new UpstreamMcpError("auth_required", `Authentication required: ${reason}`),
    invalidConfig: (reason: string) => new UpstreamMcpError("invalid_config", `Invalid auth configuration: ${reason}`),
    timeout: (timeoutMs: number) => new UpstreamMcpError("timeout", `Upstream MCP request timed out after ${timeoutMs} ms`),
    transport: (reason: string) => new UpstreamMcpError("transport", `Upstream MCP error: ${reason}`),
};

export interface ListedUpstreamTools {
    tools: RawToolDefinition[];
    catalog?: CatalogEntries;
    protocolVersion: string | null;
}

const IDLE_EVICTION_MS = 10 * 60 * 1000;
const MAX_ERROR_CHARS = 1000;
const MAX_SCRUB_CHARS = 32 * 1024;
const MAX_TOOL_PAGES = 100;

/** Per-server timeout, kept between one second and one minute. */
const clampTimeout = (timeoutMs: number) => Math.min(Math.max(timeoutMs, 1_000), 60_000);

/** Turns the text of a failed request into an error without the server's secrets or URL queries in it. */
function scrub(raw: string, secrets: string[]) {
    // Omit oversized messages rather than cutting a credential in half before masking it.
    if (raw.length > MAX_SCRUB_CHARS) return "[oversized error omitted]";
    const patterns = new Set<string>();
    for (const secret of new Set(secrets)) {
        if (!secret) continue;
        if (secret.length > MAX_SCRUB_CHARS || patterns.size >= 256) return "[REDACTED]";
        patterns.add(secret);
        patterns.add(encodeURIComponent(secret.toWellFormed()));
        patterns.add(new URLSearchParams({ v: secret }).toString().slice(2));
    }
    let sanitized = raw;
    for (const pattern of [...patterns].sort((a, b) => b.length - a.length)) {
        sanitized = sanitized.replaceAll(pattern, "[REDACTED]");
        if (sanitized.length > MAX_SCRUB_CHARS) return "[REDACTED]";
    }
    return stripUrlQueryParams(sanitized);
}

export function classifyTransportError(raw: string, secrets: string[]): UpstreamMcpError {
    let sanitized = scrub(raw, secrets);
    if (sanitized.length > MAX_ERROR_CHARS) sanitized = `${sanitized.slice(0, MAX_ERROR_CHARS)}…`;

    const lower = sanitized.toLowerCase();
    const authRequired =
        raw.startsWith("HTTP 401:") ||
        ["auth required", "authorization required", "insufficient scope", "unauthorized", "http 401", "status: 401"].some((needle) =>
            lower.includes(needle),
        );
    return authRequired ? upstreamError.authRequired(sanitized) : upstreamError.transport(sanitized);
}

class RequestTimedOut extends Error {}

function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RequestTimedOut()), timeoutMs);
    });
    return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function toUpstreamError(error: unknown, server: McpServer, secrets: string[]): UpstreamMcpError {
    if (error instanceof UpstreamMcpError) return error;
    if (error instanceof SsrfError) return upstreamError.ssrf(error.message);
    if (error instanceof RequestTimedOut || error instanceof OutboundTimeoutError) return upstreamError.timeout(server.timeoutMs);
    if (error instanceof UnauthorizedError) return classifyTransportError(`HTTP 401: ${error.message}`, secrets);
    if (error instanceof SdkHttpError && error.status > 0) {
        return classifyTransportError(`HTTP ${error.status}: ${error.message}`, secrets);
    }
    return classifyTransportError(error instanceof Error ? error.message : String(error), secrets);
}

interface ResolvedConnection {
    url: URL;
    headers: Headers;
    configHash: string;
    allowPrivate: boolean;
    /** Values that must never show up in an error message. */
    secrets: string[];
}

function setHeader(headers: Headers, name: string, value: string, invalidValue: string): void {
    try {
        headers.set(name, "");
    } catch {
        throw upstreamError.invalidConfig(`Invalid header name \`${name}\``);
    }
    try {
        headers.set(name, value);
    } catch {
        throw upstreamError.invalidConfig(invalidValue);
    }
}

function staticSecret(credential: Credential | undefined, target: URL): string {
    if (!credential) throw upstreamError.authRequired("No credential is attached to this MCP server.");
    if (credential.kind !== "static_secret") throw upstreamError.invalidConfig("This auth mode requires a static secret credential.");
    if (credential.allowedHosts.length > 0 && !httpsUrlOnAllowlist(target, credential.allowedHosts)) {
        throw upstreamError.invalidConfig(`Endpoint host does not match credential \`${credential.name}\` allowed_hosts.`);
    }

    const secret = staticSecretValue(credential);
    if (secret === null) throw upstreamError.invalidConfig("Credential is missing a static secret value.");
    return secret;
}

/** Works out where to connect and which credentials to send, as the server is configured right now. */
async function resolveConnection(server: McpServer): Promise<ResolvedConnection> {
    const allowPrivate = env().allowPrivateUpstreamUrls;
    const check = validateOutboundUrl(server.endpointUrl, allowPrivate);
    if (!check.ok) throw upstreamError.ssrf(check.message);

    const url = check.url;
    const headers = new Headers();
    const injection = server.authInjectionConfig;
    const tokenAuth = server.authMode === "bearer_token" || server.authMode === "oauth2";

    for (const [rawName, value] of Object.entries(injection.extraHeaders ?? {})) {
        const name = rawName.trim().toLowerCase();
        if (FORBIDDEN_CUSTOM_HEADERS.includes(name) || (name === "authorization" && tokenAuth)) {
            throw upstreamError.invalidConfig(`Header \`${rawName}\` is not allowed in extra_headers`);
        }
        setHeader(headers, name, value, `Invalid header value for \`${rawName}\``);
    }

    const credential =
        server.credentialId === null
            ? undefined
            : db
                  .select()
                  .from(credentials)
                  .where(and(eq(credentials.id, server.credentialId), eq(credentials.userId, server.userId)))
                  .get();

    let secret = "";
    let fingerprint = "";
    switch (server.authMode) {
        case "none":
            break;
        case "bearer_token":
            secret = staticSecret(credential, url);
            fingerprint = secret;
            setHeader(headers, "authorization", `Bearer ${secret}`, "Credential contains invalid header characters.");
            break;
        case "custom_header": {
            secret = staticSecret(credential, url);
            const rawName = injection.headerName?.trim();
            if (!rawName) throw upstreamError.invalidConfig("Custom header name is required.");
            if (FORBIDDEN_CUSTOM_HEADERS.includes(rawName.toLowerCase())) {
                throw upstreamError.invalidConfig(`Header \`${rawName}\` cannot be used for auth injection.`);
            }
            const scheme = injection.scheme?.trim();
            const rendered = scheme ? `${scheme} ${secret}` : secret;
            fingerprint = rendered;
            setHeader(headers, rawName.toLowerCase(), rendered, "Credential contains invalid header characters.");
            break;
        }
        case "query_param": {
            secret = staticSecret(credential, url);
            const param = injection.queryParam?.trim();
            if (!param) throw upstreamError.invalidConfig("Query parameter name is required.");
            url.searchParams.append(param, secret);
            fingerprint = secret;
            break;
        }
        case "oauth2":
            if (!credential) throw upstreamError.authRequired("OAuth 2.1 account is not connected yet.");
            if (credential.kind !== "oauth2") throw upstreamError.invalidConfig("OAuth 2.1 server requires an oauth2 credential.");
            secret = await oauthAccessToken(server, credential);
            fingerprint = secret;
            setHeader(headers, "authorization", `Bearer ${secret}`, "Credential contains invalid header characters.");
            break;
        default:
            throw upstreamError.invalidConfig(`Unsupported auth_mode \`${server.authMode}\``);
    }

    return {
        url,
        headers,
        configHash: sha256Hex(
            JSON.stringify([
                server.endpointUrl,
                server.authMode,
                injection,
                server.timeoutMs,
                server.credentialId,
                fingerprint && sha256Hex(fingerprint),
            ]),
        ),
        allowPrivate,
        secrets: [secret, ...Object.values(injection.extraHeaders ?? {}), ...url.searchParams.values()].filter(Boolean),
    };
}

interface PooledSession {
    configHash: string;
    client: Client;
    transport: StreamableHTTPClientTransport;
    protocolVersion: string | null;
    secrets: string[];
    lastUsed: number;
    closed: boolean;
}

const sessions = new Map<string, PooledSession>();
/** Connections being opened, so calls that arrive together share one. */
const connecting = new Map<string, { configHash: string; session: Promise<PooledSession> }>();

async function closeSession(session: PooledSession): Promise<void> {
    session.closed = true;
    if (session.transport.sessionId) {
        // Ending the session is a courtesy to the server and may not hold up the caller.
        const goodbye = session.transport.terminateSession().catch(() => {});
        await Promise.race([goodbye, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    }
    await session.client.close().catch(() => {});
}

async function evictKey(key: string): Promise<void> {
    const session = sessions.get(key);
    sessions.delete(key);
    connecting.delete(key);
    if (session) await closeSession(session);
}

async function evict(mcpServerId: number) {
    const keys = new Set([...sessions.keys(), ...connecting.keys()]);
    await Promise.all([...keys].filter((key) => key.startsWith(`${mcpServerId}/`)).map(evictKey));
}

function evictIdle(): void {
    const now = Date.now();
    for (const [mcpServerId, session] of sessions) {
        if (now - session.lastUsed >= IDLE_EVICTION_MS) void evictKey(mcpServerId);
    }
}

// The SDK may fetch several pages or an SSE stream for one operation. All consume the same budget.
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const requests = new AsyncLocalStorage<{ remaining: number; signal: AbortSignal }>();

async function fetchMcp(url: URL | string, init: RequestInit & { allowPrivate: boolean; timeoutMs: number }) {
    const budget = requests.getStore() ?? { remaining: MAX_RESPONSE_BYTES, signal: AbortSignal.timeout(init.timeoutMs) };
    const signal = init.signal ? AbortSignal.any([budget.signal, init.signal]) : budget.signal;
    const response = await safeFetch(url, { ...init, signal });
    if (!response.body) return response;
    const tooLarge = () => upstreamError.transport("Response exceeds the 8 MB limit.");
    if (Number(response.headers.get("content-length")) > budget.remaining) {
        void response.body.cancel().catch(() => {});
        throw tooLarge();
    }
    const bounded = response.body.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
                budget.remaining -= chunk.byteLength;
                if (budget.remaining < 0) throw tooLarge();
                controller.enqueue(chunk);
            },
        }),
        { signal },
    );
    const result = new Response(bounded, response);
    Object.defineProperty(result, "url", { value: response.url });
    return result;
}

async function connect(server: McpServer, resolved: ResolvedConnection): Promise<PooledSession> {
    const timeoutMs = clampTimeout(server.timeoutMs);
    const transport = new StreamableHTTPClientTransport(resolved.url, {
        requestInit: { headers: resolved.headers },
        fetch: (url, init) => fetchMcp(url, { ...init, allowPrivate: resolved.allowPrivate, timeoutMs }),
    });
    // No capabilities: upstream servers get no sampling, elicitation or roots from the gateway.
    const client = new Client(
        { name: "mcp-manager", version: appVersion },
        { capabilities: {}, versionNegotiation: { mode: "auto" }, listMaxPages: MAX_TOOL_PAGES },
    );

    const session: PooledSession = {
        configHash: resolved.configHash,
        client,
        transport,
        protocolVersion: null,
        secrets: resolved.secrets,
        lastUsed: Date.now(),
        closed: false,
    };
    client.onclose = () => {
        session.closed = true;
    };
    // The standalone event stream may fail without the session being unusable; requests report their own errors.
    client.onerror = () => {};

    try {
        await withTimeout(client.connect(transport, { timeout: timeoutMs + 1_000 }), timeoutMs);
    } catch (error) {
        await client.close().catch(() => {});
        throw toUpstreamError(error, server, resolved.secrets);
    }

    session.protocolVersion = client.getNegotiatedProtocolVersion() ?? null;
    return session;
}

async function getOrConnect(server: McpServer, key: string): Promise<PooledSession> {
    evictIdle();
    const resolved = await resolveConnection(server);

    const pooled = sessions.get(key);
    if (pooled && pooled.configHash === resolved.configHash && !pooled.closed) {
        pooled.lastUsed = Date.now();
        return pooled;
    }

    const pending = connecting.get(key);
    if (pending && pending.configHash === resolved.configHash) return pending.session;

    const opening = connect(server, resolved);
    const entry = { configHash: resolved.configHash, session: opening };
    connecting.set(key, entry);
    try {
        const session = await opening;
        if (connecting.get(key) !== entry) {
            void closeSession(session);
            throw upstreamError.transport("Server settings changed while connecting.");
        }
        const replaced = sessions.get(key);
        sessions.set(key, session);
        if (replaced) void closeSession(replaced);
        return session;
    } finally {
        if (connecting.get(key) === entry) connecting.delete(key);
    }
}

/** Runs `request` on the server's session, on a fresh one when the server has forgotten the pooled one. */
interface CallOptions {
    signal?: AbortSignal;
    userId?: number;
    onErrorText?: (text: string) => void;
}

async function onSession<T>(
    server: McpServer,
    request: (session: PooledSession, options: { timeout: number; signal: AbortSignal }) => Promise<T>,
    options: CallOptions = {},
): Promise<T> {
    const timeoutMs = clampTimeout(server.timeoutMs);
    const key = `${server.id}/${options.userId ?? server.userId}`;
    const cancelled = () => new UpstreamMcpError("cancelled", "Upstream MCP request cancelled");
    for (let attempt = 0; ; attempt++) {
        if (options.signal?.aborted) throw cancelled();
        const session = await getOrConnect(server, key);
        if (options.signal?.aborted) throw cancelled();
        const timeout = AbortSignal.timeout(timeoutMs);
        const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
        try {
            return await requests.run({ remaining: MAX_RESPONSE_BYTES, signal }, () =>
                request(session, { timeout: timeoutMs + 1000, signal }),
            );
        } catch (error) {
            if (options.signal?.aborted) throw cancelled();
            if (timeout.aborted) throw upstreamError.timeout(server.timeoutMs);
            // 404 is how the server says a session expired before it ran the request.
            const sessionExpired = error instanceof SdkHttpError && error.status === 404 && session.transport.sessionId !== undefined;
            if ((sessionExpired || session.closed) && sessions.get(key) === session) void evictKey(key);
            if (sessionExpired && attempt === 0) continue;
            const failure = toUpstreamError(error, server, session.secrets);
            if (failure.isAuthRequired && sessions.get(key) === session) {
                db.update(mcpServers)
                    .set({ syncStatus: "auth_required", lastSyncError: failure.message })
                    .where(and(eq(mcpServers.id, server.id), eq(mcpServers.userId, server.userId)))
                    .run();
            }
            throw failure;
        }
    }
}

/** Keep the agent result intact. Only the redacted failure text goes into the activity log. */
export async function callWithSummary(
    server: McpServer,
    userId: number,
    name: string,
    args: Record<string, unknown> | undefined,
    signal?: AbortSignal,
) {
    let error: string | undefined;
    const result = await sessionPool.callTool(server, name, args, {
        userId,
        signal,
        onErrorText(text) {
            const bytes = Buffer.from(redactSecrets(text));
            let end = Math.min(bytes.length, 2048);
            while (end && (bytes[end]! & 0xc0) === 0x80) end--;
            error = bytes.subarray(0, end).toString();
        },
    });
    const summary = {
        is_error: result.isError === true,
        bytes: Buffer.byteLength(JSON.stringify(result.content ?? [])),
        ...(error && { error }),
    };
    return { result, summary };
}

/** Shared servers use a different upstream session for each consuming account. */
export const sessionPool = {
    async listTools(server: McpServer): Promise<ListedUpstreamTools> {
        return onSession(server, async (session, options) => {
            const client = session.client;
            const capabilities = client.getServerCapabilities();
            const refresh = { ...options, cacheMode: "refresh" as const };
            const prompts = server.offerPrompts && capabilities?.prompts;
            const resources = server.offerResources && capabilities?.resources;
            const { tools } = capabilities?.tools || !(prompts || resources) ? await client.listTools({}, refresh) : { tools: [] };
            const listed: ListedUpstreamTools = { tools, protocolVersion: session.protocolVersion };
            if (server.offerPrompts || server.offerResources) {
                const catalog: CatalogEntries = { prompts: [], resources: [], templates: [] };
                if (prompts) catalog.prompts = (await client.listPrompts({}, refresh)).prompts;
                if (resources) {
                    catalog.resources = (await client.listResources({}, refresh)).resources;
                    try {
                        catalog.templates = (await client.listResourceTemplates({}, refresh)).resourceTemplates;
                    } catch (error) {
                        if (!(error instanceof ProtocolError && error.code === ProtocolErrorCode.MethodNotFound)) throw error;
                    }
                }
                listed.catalog = catalog;
            }
            return listed;
        });
    },
    async callTool(
        server: McpServer,
        upstreamName: string,
        args: Record<string, unknown> | undefined,
        options: CallOptions = {},
    ): Promise<CallToolResult> {
        return onSession(
            server,
            async (session, request) => {
                const result = await session.client.callTool({ name: upstreamName, arguments: args }, request);
                if (result.isError && options.onErrorText) {
                    const first = result.content.find((item) => item.type === "text");
                    if (first?.type === "text") options.onErrorText(scrub(first.text, session.secrets));
                }
                return result;
            },
            options,
        );
    },
    catalog<T>(
        server: McpServer,
        request: (client: Client, options: { timeout: number; signal: AbortSignal; cacheMode: "refresh" }) => Promise<T>,
        signal: AbortSignal,
    ) {
        return onSession(server, (session, options) => request(session.client, { ...options, cacheMode: "refresh" }), { signal });
    },
    /** Drops the server's connection, e.g. after its settings changed. */
    async evictServer(mcpServerId: number): Promise<void> {
        await evict(mcpServerId);
    },
    async evictServersUsingCredential(credentialId: number): Promise<void> {
        const servers = db.select({ id: mcpServers.id }).from(mcpServers).where(eq(mcpServers.credentialId, credentialId)).all();
        await Promise.all(servers.map((server) => evict(server.id)));
    },
};
