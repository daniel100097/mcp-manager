import type { FetchLike, OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/client";
import {
    checkResourceAllowed,
    discoverOAuthServerInfo,
    exchangeAuthorization,
    type OAuthDiscoveryState,
    OAuthError,
    OAuthErrorCode,
    refreshAuthorization,
    registerClient,
    resourceUrlFromServerUrl,
    startAuthorization,
    validateAuthorizationResponseIssuer,
} from "@modelcontextprotocol/client";
import { and, eq, lt } from "drizzle-orm";
import { sessionUser } from "../auth/session";
import { decrypt, decryptJson, encryptJson, randomBase62 } from "../crypto";
import { type Credential, credentials, db, isUniqueViolation, type McpServer, mcpServers, oauthFlows, type User } from "../db";
import { readPayload, sealPayload } from "../domain/credentials";
import { slugifyCredential } from "../domain/slugs";
import { env } from "../env";
import { json, type RequestInfo } from "../request";
import { sessionPool, upstreamError } from "./client";
import { publicHttpsBaseUrl, safeFetch, stripUrlQueryParams, validateOutboundUrl } from "./ssrf";
import { scheduleSync } from "./sync";

const FLOW_LIFETIME_MS = 10 * 60 * 1000;
const OAUTH_HTTP_TIMEOUT_MS = 30_000;
const MAX_OAUTH_RESPONSE_BYTES = 1024 * 1024;
/** A token this close to expiring is refreshed before use. */
const EXPIRY_SKEW_MS = 60_000;

/** Why signing in to a server's OAuth provider could not start. `message` is shown to the user. */
export class OAuthFlowError extends Error {}

/** What an OAuth credential stores once a sign-in has started: `{ type: "oauth2", stored }`. */
interface StoredOAuth {
    /** The client registered for this server by Dynamic Client Registration or as a metadata document. */
    client?: OAuthClientInformationMixed;
    tokens?: OAuthTokens;
    /** The authorization server the tokens came from. They are never sent anywhere else. */
    discovery?: OAuthDiscoveryState;
    /** RFC 8707 resource indicator sent when the tokens were requested. */
    resource?: string;
}

/** A sign-in that has not come back yet, kept encrypted in `oauth_flows.payload`. */
interface PendingFlow {
    credentialId: number;
    codeVerifier: string;
    clientId: string;
    discovery: OAuthDiscoveryState;
    scopes: string[];
    resource?: string;
    useClientMetadataDoc: boolean;
}

/** Where the upstream provider sends the browser back to: `<APP_URL>/mcp-servers/oauth/callback`. */
export function oauthCallbackUrl(): string {
    return `${publicHttpsBaseUrl(env().appUrl) ?? env().appUrl}/mcp-servers/oauth/callback`;
}

function clientMetadataUrl(): string | null {
    const base = publicHttpsBaseUrl(env().appUrl);
    return base ? `${base}/.well-known/mcp-client-metadata.json` : null;
}

/** `fetch` for discovery, registration and token requests: SSRF-guarded, bounded in time and size. */
const oauthFetch: FetchLike = async (url, init) => {
    const signal = AbortSignal.timeout(OAUTH_HTTP_TIMEOUT_MS);
    const response = await safeFetch(url, {
        ...init,
        allowPrivate: env().allowPrivateUpstreamUrls,
        timeoutMs: OAUTH_HTTP_TIMEOUT_MS,
        signal,
    });

    const chunks: Uint8Array[] = [];
    let bytes = 0;
    if (response.body) {
        for await (const chunk of response.body) {
            bytes += chunk.byteLength;
            if (bytes > MAX_OAUTH_RESPONSE_BYTES) throw new Error("OAuth HTTP response body too large");
            chunks.push(chunk);
        }
    }
    // A 204 or 304 may not carry a body, not even an empty one.
    const body = [204, 205, 304].includes(response.status) ? null : Buffer.concat(chunks);
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
};

const describe = (error: unknown) => stripUrlQueryParams(error instanceof Error ? error.message : String(error));

function storedOAuth(credential: Pick<Credential, "secretPayload">): StoredOAuth {
    const payload = readPayload(credential);
    return payload.type === "oauth2" ? ((payload.stored ?? {}) as StoredOAuth) : {};
}

function ownedCredential(userId: number, credentialId: number): Credential | undefined {
    return db
        .select()
        .from(credentials)
        .where(and(eq(credentials.id, credentialId), eq(credentials.userId, userId)))
        .get();
}

function saveStored(credentialId: number, stored: StoredOAuth, columns: Partial<typeof credentials.$inferInsert> = {}): void {
    db.update(credentials)
        .set({ secretPayload: sealPayload({ type: "oauth2", stored: { ...stored } }), ...columns })
        .where(eq(credentials.id, credentialId))
        .run();
}

function saveTokens(credentialId: number, stored: StoredOAuth, tokens: OAuthTokens): void {
    const now = new Date();
    saveStored(
        credentialId,
        { ...stored, tokens },
        {
            oauthStatus: "connected",
            oauthExpiresAt: tokens.expires_in === undefined ? null : new Date(now.getTime() + tokens.expires_in * 1000),
            lastRefreshedAt: now,
        },
    );
}

/** The OAuth client the user registered with the provider by hand and entered in the server's settings. */
function userRegisteredClient(server: McpServer): OAuthClientInformationMixed | undefined {
    const clientId = server.oauthConfig?.clientId?.trim();
    if (!clientId) return undefined;
    return { client_id: clientId, ...(server.oauthClientSecret ? { client_secret: decrypt(server.oauthClientSecret) } : {}) };
}

/** The OAuth client this server signs in as: the user's own, or else the one registered for it automatically. */
const clientFor = (server: McpServer, stored: StoredOAuth) => userRegisteredClient(server) ?? stored.client;

const refreshes = new Map<number, Promise<string>>();

async function refreshAccessToken(server: McpServer, credential: Credential, stored: StoredOAuth): Promise<string> {
    const refreshToken = stored.tokens?.refresh_token;
    const client = clientFor(server, stored);
    if (!refreshToken || !client || !stored.discovery) {
        db.update(credentials).set({ oauthStatus: "expired" }).where(eq(credentials.id, credential.id)).run();
        throw upstreamError.authRequired("The OAuth 2.1 access token has expired. Connect this server again in the UI.");
    }

    let tokens: OAuthTokens;
    try {
        tokens = await refreshAuthorization(stored.discovery.authorizationServerUrl, {
            metadata: stored.discovery.authorizationServerMetadata,
            clientInformation: client,
            refreshToken,
            resource: stored.resource,
            fetchFn: oauthFetch,
        });
    } catch (error) {
        const rejected =
            error instanceof OAuthError &&
            error.code !== OAuthErrorCode.ServerError &&
            error.code !== OAuthErrorCode.TemporarilyUnavailable;
        if (!rejected) throw upstreamError.transport(`OAuth token refresh failed: ${describe(error)}`);

        // A sign-in that finished meanwhile has stored a newer refresh token, which is still good.
        const current = ownedCredential(credential.userId, credential.id);
        if (current && storedOAuth(current).tokens?.refresh_token === refreshToken) {
            db.update(credentials).set({ oauthStatus: "expired" }).where(eq(credentials.id, credential.id)).run();
        }
        throw upstreamError.authRequired(`OAuth token refresh was rejected: ${describe(error)}`);
    }

    // Read again: nothing saved while the request was under way may be lost.
    const current = ownedCredential(credential.userId, credential.id);
    saveTokens(credential.id, current ? storedOAuth(current) : stored, tokens);
    return tokens.access_token;
}

/** The access token to call `server` with, refreshed first when it has expired. @throws UpstreamMcpError */
export async function oauthAccessToken(server: McpServer, credential: Credential): Promise<string> {
    const stored = storedOAuth(credential);
    if (!stored.tokens) {
        throw upstreamError.authRequired("OAuth 2.1 authorization is required. Connect this server in the UI.");
    }

    const expired = credential.oauthExpiresAt !== null && credential.oauthExpiresAt.getTime() - EXPIRY_SKEW_MS <= Date.now();
    if (!expired) return stored.tokens.access_token;

    // Calls that find the token expired together share one refresh: a refresh token may work only once.
    let refresh = refreshes.get(credential.id);
    if (!refresh) {
        refresh = refreshAccessToken(server, credential, stored).finally(() => refreshes.delete(credential.id));
        refreshes.set(credential.id, refresh);
    }
    return refresh;
}

/** The server's own OAuth credential, created the first time it is needed. */
function dedicatedCredential(user: User, server: McpServer): Credential {
    if (server.credentialId !== null) {
        const existing = ownedCredential(user.id, server.credentialId);
        if (existing?.kind === "oauth2") return existing;
    }

    const baseSlug = slugifyCredential(`${server.slug}-oauth-${server.id}`);
    for (let suffix = 1; ; suffix++) {
        try {
            const created = db
                .insert(credentials)
                .values({
                    userId: user.id,
                    name: `${server.name} OAuth`,
                    slug: suffix === 1 ? baseSlug : `${baseSlug}-${suffix}`,
                    kind: "oauth2",
                    allowedHosts: [],
                    secretPayload: sealPayload({ type: "oauth2", stored: null }),
                    oauthStatus: "disconnected",
                })
                .returning()
                .get();
            db.update(mcpServers).set({ credentialId: created.id }).where(eq(mcpServers.id, server.id)).run();
            return created;
        } catch (error) {
            if (!isUniqueViolation(error) || suffix > 50) throw error;
        }
    }
}

function registrationMetadata(): OAuthClientMetadata {
    const metadata = {
        client_name: "mcp-manager",
        redirect_uris: [oauthCallbackUrl()],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        // Not in the SDK's type, and what tells an OpenID provider that the redirect URI is a web address.
        application_type: "web",
    };
    return metadata;
}

/** Starts signing in to the server's OAuth provider and returns the URL to send the browser to. @throws OAuthFlowError */
export async function startOAuthFlow(user: User, server: McpServer): Promise<string> {
    if (server.userId !== user.id) throw new OAuthFlowError("MCP server not found.");
    if (server.authMode !== "oauth2") throw new OAuthFlowError("Switch this MCP server to OAuth 2.1 authentication first.");

    const endpoint = validateOutboundUrl(server.endpointUrl, env().allowPrivateUpstreamUrls);
    if (!endpoint.ok) throw new OAuthFlowError(`Invalid endpoint URL: ${endpoint.message}`);

    const credential = dedicatedCredential(user, server);
    const stored = storedOAuth(credential);

    const info = await discoverOAuthServerInfo(endpoint.url, { fetchFn: oauthFetch }).catch((error) => {
        throw new OAuthFlowError(`OAuth metadata discovery failed: ${describe(error)}`);
    });
    const metadata = info.authorizationServerMetadata;
    if (!metadata) {
        throw new OAuthFlowError("OAuth metadata discovery failed: this MCP server names no OAuth authorization server.");
    }
    const discovery: OAuthDiscoveryState = { ...info };

    let resource: string | undefined;
    if (info.resourceMetadata) {
        const requested = resourceUrlFromServerUrl(endpoint.url);
        if (!checkResourceAllowed({ requestedResource: requested, configuredResource: info.resourceMetadata.resource })) {
            throw new OAuthFlowError("OAuth metadata discovery failed: the protected resource it describes is not this MCP server.");
        }
        resource = info.resourceMetadata.resource;
    }

    const configuredScopes = server.oauthConfig?.scopes ?? [];
    const scopes = configuredScopes.length > 0 ? configuredScopes : [...new Set(info.resourceMetadata?.scopes_supported ?? [])];
    // A refresh token is what keeps the server connected after the access token runs out.
    if (configuredScopes.length === 0 && metadata.scopes_supported?.includes("offline_access") && !scopes.includes("offline_access")) {
        scopes.push("offline_access");
    }
    const scope = scopes.length > 0 ? scopes.join(" ") : undefined;

    // A client the user registered comes first, then a metadata document where the authorization server
    // reads those, then registering one on the spot (or the one registered there last time).
    const metadataUrl = clientMetadataUrl();
    let client = userRegisteredClient(server);
    let useClientMetadataDoc = false;
    if (!client) {
        const registered = stored.client?.issuer === info.authorizationServerUrl ? stored.client : undefined;
        if (metadata.client_id_metadata_document_supported === true && metadataUrl) {
            client = { client_id: metadataUrl, issuer: info.authorizationServerUrl };
            useClientMetadataDoc = true;
        } else if (registered && registered.client_id !== metadataUrl) {
            client = registered;
        } else {
            const created = await registerClient(info.authorizationServerUrl, {
                metadata,
                clientMetadata: registrationMetadata(),
                scope,
                fetchFn: oauthFetch,
            }).catch((error) => {
                throw new OAuthFlowError(`OAuth dynamic client registration failed: ${describe(error)}`);
            });
            client = { ...created, issuer: info.authorizationServerUrl };
        }
        // The tokens of an earlier sign-in stay as they are until this one comes back with new ones.
        saveStored(credential.id, { ...stored, client });
    }

    const state = randomBase62(48);
    const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
        metadata,
        clientInformation: client,
        redirectUrl: oauthCallbackUrl(),
        scope,
        state,
        resource,
    }).catch((error) => {
        throw new OAuthFlowError(`OAuth authorization URL failed: ${describe(error)}`);
    });

    const flow: PendingFlow = {
        credentialId: credential.id,
        codeVerifier,
        clientId: client.client_id,
        discovery,
        scopes,
        resource,
        useClientMetadataDoc,
    };
    db.delete(oauthFlows)
        .where(and(eq(oauthFlows.kind, "upstream"), lt(oauthFlows.expiresAt, new Date())))
        .run();
    db.insert(oauthFlows)
        .values({
            state,
            kind: "upstream",
            userId: user.id,
            mcpServerId: server.id,
            payload: encryptJson(flow),
            expiresAt: new Date(Date.now() + FLOW_LIFETIME_MS),
        })
        .run();

    return authorizationUrl.href;
}

/**
 * Sends the browser back to the web UI. Problems travel as a fixed code in `oauth_error`, never as text
 * from the query string, so a forged callback link cannot put words on the page.
 */
function backToUi(path: string, outcome: { oauth: "connected" } | { oauth_error: string }): Response {
    return new Response(null, { status: 302, headers: { location: `${path}?${new URLSearchParams(outcome)}` } });
}

/** Handles `GET /mcp-servers/oauth/callback`: stores the tokens and redirects to the server's page. */
export async function handleOAuthCallback(request: Request, _info: RequestInfo): Promise<Response> {
    const user = await sessionUser(request);
    if (!user) return new Response(null, { status: 302, headers: { location: "/login" } });

    const query = new URL(request.url).searchParams;
    const state = query.get("state");
    if (!state) return backToUi("/mcp-servers", { oauth_error: "missing_state" });

    // Only the user who started this sign-in may finish or cancel it, and only once.
    const pending = db
        .select()
        .from(oauthFlows)
        .where(and(eq(oauthFlows.state, state), eq(oauthFlows.kind, "upstream"), eq(oauthFlows.userId, user.id)))
        .get();
    if (!pending) return backToUi("/mcp-servers", { oauth_error: "state_mismatch" });
    db.delete(oauthFlows).where(eq(oauthFlows.state, state)).run();
    if (pending.expiresAt <= new Date()) return backToUi("/mcp-servers", { oauth_error: "expired" });

    if (query.has("error")) return backToUi("/mcp-servers", { oauth_error: "denied" });
    const code = query.get("code");
    if (!code) return backToUi("/mcp-servers", { oauth_error: "missing_code" });

    const flow = decryptJson<PendingFlow>(pending.payload);
    const server =
        pending.mcpServerId === null
            ? undefined
            : db
                  .select()
                  .from(mcpServers)
                  .where(and(eq(mcpServers.id, pending.mcpServerId), eq(mcpServers.userId, user.id)))
                  .get();
    if (!server) return backToUi("/mcp-servers", { oauth_error: "server_gone" });

    const serverPage = `/mcp-servers/${server.id}`;
    const credential = ownedCredential(user.id, flow.credentialId);
    const stored = credential ? storedOAuth(credential) : {};
    const client = clientFor(server, stored);
    if (server.authMode !== "oauth2" || server.credentialId !== flow.credentialId || !credential || client?.client_id !== flow.clientId) {
        return backToUi(serverPage, { oauth_error: "configuration_changed" });
    }

    const metadata = flow.discovery.authorizationServerMetadata;
    try {
        validateAuthorizationResponseIssuer({
            iss: query.get("iss") ?? undefined,
            expectedIssuer: metadata?.issuer,
            issParameterSupported: metadata?.authorization_response_iss_parameter_supported === true,
        });
    } catch {
        return backToUi(serverPage, { oauth_error: "issuer_mismatch" });
    }

    let tokens: OAuthTokens;
    try {
        tokens = await exchangeAuthorization(flow.discovery.authorizationServerUrl, {
            metadata,
            clientInformation: client,
            authorizationCode: code,
            codeVerifier: flow.codeVerifier,
            redirectUri: oauthCallbackUrl(),
            resource: flow.resource,
            fetchFn: oauthFetch,
        });
    } catch (error) {
        db.update(mcpServers)
            .set({ syncStatus: "auth_required", lastSyncError: `OAuth token exchange failed: ${describe(error)}` })
            .where(eq(mcpServers.id, server.id))
            .run();
        return backToUi(serverPage, { oauth_error: "token_exchange_failed" });
    }

    saveTokens(credential.id, { ...stored, discovery: flow.discovery, resource: flow.resource }, tokens);
    db.update(mcpServers)
        .set({
            oauthConfig: {
                authorizationEndpoint: metadata?.authorization_endpoint,
                tokenEndpoint: metadata?.token_endpoint,
                registrationEndpoint: metadata?.registration_endpoint,
                issuer: metadata?.issuer,
                // Only ever the client the user entered. One registered automatically stays in the credential.
                clientId: server.oauthConfig?.clientId,
                scopes: tokens.scope ? tokens.scope.split(/\s+/).filter(Boolean) : flow.scopes,
                resource: flow.resource,
                useClientMetadataDoc: flow.useClientMetadataDoc,
            },
        })
        .where(eq(mcpServers.id, server.id))
        .run();

    await sessionPool.evictServer(server.id);
    scheduleSync(server.id);
    return backToUi(serverPage, { oauth: "connected" });
}

/** Serves `GET /.well-known/mcp-client-metadata.json` (404 unless APP_URL is public HTTPS). */
export function handleClientMetadata(_request: Request): Response {
    const base = publicHttpsBaseUrl(env().appUrl);
    if (!base) return new Response("Not found", { status: 404 });

    return json({
        client_id: `${base}/.well-known/mcp-client-metadata.json`,
        client_name: "mcp-manager",
        client_uri: base,
        redirect_uris: [`${base}/mcp-servers/oauth/callback`],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: "web",
    });
}
