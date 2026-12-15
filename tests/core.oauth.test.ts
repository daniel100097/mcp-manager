import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { encrypt } from "../src/server/crypto";
import { credentials, db, type McpServer, mcpServers, mcpTools, oauthFlows, type User } from "../src/server/db";
import { readPayload } from "../src/server/domain/credentials";
import { sessionPool, UpstreamMcpError } from "../src/server/upstream/client";
import { handleOAuthCallback, OAuthFlowError, oauthCallbackUrl, startOAuthFlow } from "../src/server/upstream/oauth";
import { scheduledSyncsSettled, syncTools } from "../src/server/upstream/sync";
import { createUser } from "./helpers";
import { allowPrivateUpstreams, createServer, reloadServer, serve, sessionCookie, setUpCoreTests, startUpstream } from "./helpers.core";

setUpCoreTests();

const INFO = { clientIp: "127.0.0.1" };

/** An OAuth authorization server that also protects an MCP endpoint at `/mcp`, the way a hosted MCP server does. */
function startProvider(options: { clientIdMetadataDocuments?: boolean; requireIssuer?: boolean } = {}) {
    const state = {
        registrations: [] as Record<string, unknown>[],
        tokenRequests: [] as { params: Record<string, string>; authorization: string | null }[],
        /** PKCE challenge of the authorization request the "browser" last made. */
        codeChallenge: "",
        accessToken: "",
        refreshToken: "",
        issued: 0,
        rejectRefresh: false,
    };

    const mcp = startUpstream({
        authorize: (request) => state.accessToken !== "" && request.headers.get("authorization") === `Bearer ${state.accessToken}`,
    });
    const base = new URL(mcp.url).origin;

    const issue = () => {
        state.issued++;
        state.accessToken = `access-${state.issued}`;
        state.refreshToken = `refresh-${state.issued}`;
        return Response.json({
            access_token: state.accessToken,
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: state.refreshToken,
            scope: "mcp:read offline_access",
        });
    };
    const refuse = (error: string) => Response.json({ error, error_description: "refused by the test provider" }, { status: 400 });

    const provider = serve(async (request) => {
        const { pathname } = new URL(request.url);
        const origin = new URL(request.url).origin;

        if (pathname === "/.well-known/oauth-authorization-server") {
            return Response.json({
                issuer: origin,
                authorization_response_iss_parameter_supported: options.requireIssuer ?? false,
                authorization_endpoint: `${origin}/authorize`,
                token_endpoint: `${origin}/token`,
                registration_endpoint: `${origin}/register`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                scopes_supported: ["mcp:read", "offline_access"],
                ...(options.clientIdMetadataDocuments ? { client_id_metadata_document_supported: true } : {}),
            });
        }
        if (pathname === "/register") {
            const body = (await request.json()) as Record<string, unknown>;
            state.registrations.push(body);
            return Response.json({ ...body, client_id: `dcr-client-${state.registrations.length}` }, { status: 201 });
        }
        if (pathname === "/token") {
            const params = Object.fromEntries(new URLSearchParams(await request.text()));
            state.tokenRequests.push({ params, authorization: request.headers.get("authorization") });

            if (params.grant_type === "authorization_code") {
                const challenge = createHash("sha256")
                    .update(params.code_verifier ?? "")
                    .digest("base64url");
                if (params.code !== "good-code" || challenge !== state.codeChallenge) return refuse("invalid_grant");
                return issue();
            }
            if (params.grant_type === "refresh_token") {
                if (state.rejectRefresh || params.refresh_token !== state.refreshToken) return refuse("invalid_grant");
                return issue();
            }
            return refuse("unsupported_grant_type");
        }
        return new Response("not found", { status: 404 });
    });

    // The MCP endpoint says where its authorization server is.
    const resource = serve(async (request) => {
        const { pathname, origin } = new URL(request.url);
        if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
            return Response.json({ resource: `${origin}/mcp`, authorization_servers: [provider.url], scopes_supported: ["mcp:read"] });
        }
        if (pathname === "/mcp") {
            return fetch(new Request(`${base}/mcp`, { method: request.method, headers: request.headers, body: request.body }));
        }
        return new Response("not found", { status: 404 });
    });

    /** What the user's browser does: visits the authorization URL and comes back with a code. */
    const visit = (authorizationUrl: string) => {
        const url = new URL(authorizationUrl);
        state.codeChallenge = url.searchParams.get("code_challenge") ?? "";
        return url;
    };

    return { state, mcpUrl: `${resource.url}/mcp`, url: provider.url, visit };
}

async function callback(user: User | null, query: Record<string, string>): Promise<Response> {
    const request = new Request(`http://localhost:8000/mcp-servers/oauth/callback?${new URLSearchParams(query)}`, {
        headers: user ? { cookie: await sessionCookie(user) } : {},
    });
    return handleOAuthCallback(request, INFO);
}

const credentialOf = (server: McpServer) =>
    db
        .select()
        .from(credentials)
        .where(eq(credentials.id, reloadServer(server).credentialId!))
        .get()!;
const flows = () => db.select().from(oauthFlows).all();

describe("signing in to an MCP server's OAuth provider", () => {
    test("registers a client, sends the browser off with PKCE, stores the tokens and syncs the tools", async () => {
        allowPrivateUpstreams();
        const provider = startProvider();
        const user = await createUser();
        const stranger = await createUser();
        const server = createServer(user, { endpointUrl: provider.mcpUrl, authMode: "oauth2", syncStatus: "auth_required" });

        // Not signed in yet.
        expect((await syncTools(server.id)).status).toBe("auth_required");

        const authorization = provider.visit(await startOAuthFlow(user, server));
        expect(authorization.origin + authorization.pathname).toBe(`${provider.url}/authorize`);
        const sent = Object.fromEntries(authorization.searchParams);
        expect(sent).toMatchObject({
            response_type: "code",
            client_id: "dcr-client-1",
            code_challenge_method: "S256",
            redirect_uri: "http://localhost:8000/mcp-servers/oauth/callback",
            scope: "mcp:read offline_access",
            resource: provider.mcpUrl,
        });
        expect(sent.code_challenge).toMatch(/^[\w-]{43}$/);
        expect(sent.state).toMatch(/^\w{48}$/);
        expect(provider.state.registrations).toEqual([
            expect.objectContaining({
                client_name: "mcp-manager",
                redirect_uris: [oauthCallbackUrl()],
                grant_types: ["authorization_code", "refresh_token"],
                token_endpoint_auth_method: "none",
                application_type: "web",
            }),
        ]);

        // The server got an OAuth credential of its own, and the sign-in waits in the database, encrypted.
        expect(credentialOf(server)).toMatchObject({ userId: user.id, kind: "oauth2", oauthStatus: "disconnected" });
        expect(flows()).toMatchObject([{ state: sent.state, kind: "upstream", userId: user.id, mcpServerId: server.id }]);
        expect(flows()[0]!.payload).not.toContain("codeVerifier");

        // Nobody but the user who started it can finish or cancel the sign-in.
        expect((await callback(null, { code: "good-code", state: sent.state! })).headers.get("location")).toBe("/login");
        const forged = await callback(stranger, { error: "access_denied", state: sent.state! });
        expect(forged.headers.get("location")).toBe("/mcp-servers?oauth_error=state_mismatch");
        expect((await callback(user, { code: "good-code" })).headers.get("location")).toBe("/mcp-servers?oauth_error=missing_state");
        expect(flows()).toHaveLength(1);

        const done = await callback(user, { code: "good-code", state: sent.state! });
        expect(done.status).toBe(302);
        expect(done.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth=connected`);
        expect(flows()).toHaveLength(0);

        expect(provider.state.tokenRequests).toHaveLength(1);
        expect(provider.state.tokenRequests[0]!.params).toMatchObject({
            grant_type: "authorization_code",
            code: "good-code",
            client_id: "dcr-client-1",
            redirect_uri: "http://localhost:8000/mcp-servers/oauth/callback",
            resource: provider.mcpUrl,
        });

        const credential = credentialOf(server);
        expect(credential.oauthStatus).toBe("connected");
        expect(credential.oauthExpiresAt!.getTime()).toBeGreaterThan(Date.now() + 3500 * 1000);
        expect(credential.lastRefreshedAt).not.toBeNull();
        expect(credential.secretPayload).not.toContain("access-1");
        expect(readPayload(credential)).toMatchObject({
            type: "oauth2",
            stored: { tokens: { access_token: "access-1", refresh_token: "refresh-1" }, client: { client_id: "dcr-client-1" } },
        });
        expect(reloadServer(server).oauthConfig).toMatchObject({
            authorizationEndpoint: `${provider.url}/authorize`,
            tokenEndpoint: `${provider.url}/token`,
            registrationEndpoint: `${provider.url}/register`,
            issuer: provider.url,
            scopes: ["mcp:read", "offline_access"],
            resource: provider.mcpUrl,
            useClientMetadataDoc: false,
        });

        // The callback queued a tool sync, which now gets through with the access token.
        await scheduledSyncsSettled();
        expect(reloadServer(server).syncStatus).toBe("ok");
        expect(db.select().from(mcpTools).where(eq(mcpTools.mcpServerId, server.id)).all()).toHaveLength(2);

        // The code was for one use: coming back again finds nothing to finish.
        const replay = await callback(user, { code: "good-code", state: sent.state! });
        expect(replay.headers.get("location")).toBe("/mcp-servers?oauth_error=state_mismatch");
        expect(provider.state.tokenRequests).toHaveLength(1);
    });

    test("refreshes an expired access token once, and asks for a new sign-in when that is refused", async () => {
        allowPrivateUpstreams();
        const provider = startProvider();
        const user = await createUser();
        const server = createServer(user, { endpointUrl: provider.mcpUrl, authMode: "oauth2" });

        const authorization = provider.visit(await startOAuthFlow(user, server));
        await callback(user, { code: "good-code", state: authorization.searchParams.get("state")! });
        await scheduledSyncsSettled();
        const expire = () =>
            db
                .update(credentials)
                .set({ oauthExpiresAt: new Date(Date.now() - 1000) })
                .where(eq(credentials.id, credentialOf(server).id))
                .run();

        expire();
        const calls = await Promise.all([
            sessionPool.callTool(reloadServer(server), "echo-exact", { message: "one" }),
            sessionPool.callTool(reloadServer(server), "echo-exact", { message: "two" }),
        ]);
        expect(calls.map((result) => result.isError ?? false)).toEqual([false, false]);

        const refreshRequests = provider.state.tokenRequests.filter((request) => request.params.grant_type === "refresh_token");
        expect(refreshRequests).toHaveLength(1);
        expect(refreshRequests[0]!.params).toMatchObject({
            refresh_token: "refresh-1",
            client_id: "dcr-client-1",
            resource: provider.mcpUrl,
        });
        expect(readPayload(credentialOf(server))).toMatchObject({
            stored: { tokens: { access_token: "access-2", refresh_token: "refresh-2" } },
        });
        expect(credentialOf(server).oauthExpiresAt!.getTime()).toBeGreaterThan(Date.now());

        provider.state.rejectRefresh = true;
        expire();
        const error = await sessionPool.callTool(reloadServer(server), "echo-exact", { message: "three" }).catch((thrown) => thrown);
        expect(error).toBeInstanceOf(UpstreamMcpError);
        expect(error.kind).toBe("auth_required");
        expect(error.message).not.toContain("refresh-2");
        expect(credentialOf(server).oauthStatus).toBe("expired");
        expect((await syncTools(server.id)).status).toBe("auth_required");

        // Signing in again makes it whole.
        provider.state.rejectRefresh = false;
        const again = provider.visit(await startOAuthFlow(user, reloadServer(server)));
        expect(again.searchParams.get("client_id")).toBe("dcr-client-1");
        expect(provider.state.registrations).toHaveLength(1);
        await callback(user, { code: "good-code", state: again.searchParams.get("state")! });
        await scheduledSyncsSettled();
        expect(credentialOf(server).oauthStatus).toBe("connected");
        expect(reloadServer(server).syncStatus).toBe("ok");
    });

    test("uses the client the user registered by hand, with its secret and scopes", async () => {
        allowPrivateUpstreams();
        const provider = startProvider();
        const user = await createUser();
        const server = createServer(user, {
            endpointUrl: provider.mcpUrl,
            authMode: "oauth2",
            oauthConfig: { clientId: "pre-registered", scopes: ["custom:scope"] },
            oauthClientSecret: encrypt("pre-registered-secret"),
        });

        const authorization = provider.visit(await startOAuthFlow(user, server));
        expect(authorization.searchParams.get("client_id")).toBe("pre-registered");
        expect(authorization.searchParams.get("scope")).toBe("custom:scope");
        expect(provider.state.registrations).toHaveLength(0);

        const done = await callback(user, { code: "good-code", state: authorization.searchParams.get("state")! });
        expect(done.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth=connected`);

        const tokenRequest = provider.state.tokenRequests[0]!;
        const basic = `Basic ${Buffer.from("pre-registered:pre-registered-secret").toString("base64")}`;
        expect(tokenRequest.authorization === basic || tokenRequest.params.client_secret === "pre-registered-secret").toBe(true);
        expect(reloadServer(server).oauthConfig).toMatchObject({ clientId: "pre-registered" });
        expect(JSON.stringify(reloadServer(server))).not.toContain("pre-registered-secret");
        await scheduledSyncsSettled();
    });

    test("names itself by its metadata document where the provider reads those", async () => {
        allowPrivateUpstreams({ appUrl: "https://mcp.example.com" });
        const provider = startProvider({ clientIdMetadataDocuments: true });
        const user = await createUser();
        const server = createServer(user, { endpointUrl: provider.mcpUrl, authMode: "oauth2" });

        const authorization = provider.visit(await startOAuthFlow(user, server));
        expect(authorization.searchParams.get("client_id")).toBe("https://mcp.example.com/.well-known/mcp-client-metadata.json");
        expect(authorization.searchParams.get("redirect_uri")).toBe("https://mcp.example.com/mcp-servers/oauth/callback");
        expect(provider.state.registrations).toHaveLength(0);

        await callback(user, { code: "good-code", state: authorization.searchParams.get("state")! });
        await scheduledSyncsSettled();
        expect(reloadServer(server).oauthConfig).toMatchObject({ useClientMetadataDoc: true });
        expect(reloadServer(server).oauthConfig!.clientId).toBeUndefined();
        expect(credentialOf(server).oauthStatus).toBe("connected");
    });

    test("requires the issuer when the provider advertises issuer identification", async () => {
        allowPrivateUpstreams();
        const provider = startProvider({ requireIssuer: true });
        const user = await createUser();
        const server = createServer(user, { endpointUrl: provider.mcpUrl, authMode: "oauth2" });
        const authorization = provider.visit(await startOAuthFlow(user, server));
        const response = await callback(user, { code: "good-code", state: authorization.searchParams.get("state")! });
        expect(response.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth_error=issuer_mismatch`);
        expect(provider.state.tokenRequests).toHaveLength(0);
    });

    test("reports a refused or broken sign-in without storing anything", async () => {
        allowPrivateUpstreams();
        const provider = startProvider();
        const user = await createUser();
        const server = createServer(user, { endpointUrl: provider.mcpUrl, authMode: "oauth2" });

        const denied = provider.visit(await startOAuthFlow(user, server));
        const refused = await callback(user, {
            error: "access_denied",
            error_description: "<b>spoof</b>",
            state: denied.searchParams.get("state")!,
        });
        expect(refused.headers.get("location")).toBe("/mcp-servers?oauth_error=denied");
        expect(flows()).toHaveLength(0);

        const wrongCode = provider.visit(await startOAuthFlow(user, server));
        const failed = await callback(user, { code: "bad-code", state: wrongCode.searchParams.get("state")! });
        expect(failed.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth_error=token_exchange_failed`);
        expect(reloadServer(server)).toMatchObject({
            syncStatus: "auth_required",
            lastSyncError: expect.stringContaining("OAuth token exchange failed"),
        });
        expect(credentialOf(server).oauthStatus).toBe("disconnected");

        const wrongIssuer = provider.visit(await startOAuthFlow(user, server));
        const mixedUp = await callback(user, {
            code: "good-code",
            iss: "https://evil.example",
            state: wrongIssuer.searchParams.get("state")!,
        });
        expect(mixedUp.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth_error=issuer_mismatch`);

        // A sign-in is good for ten minutes.
        const late = provider.visit(await startOAuthFlow(user, server));
        db.update(oauthFlows)
            .set({ expiresAt: new Date(Date.now() - 1000) })
            .run();
        const expired = await callback(user, { code: "good-code", state: late.searchParams.get("state")! });
        expect(expired.headers.get("location")).toBe("/mcp-servers?oauth_error=expired");

        // The server was switched to another kind of authentication while the browser was away.
        const changed = provider.visit(await startOAuthFlow(user, server));
        db.update(mcpServers).set({ authMode: "none" }).where(eq(mcpServers.id, server.id)).run();
        const stale = await callback(user, { code: "good-code", state: changed.searchParams.get("state")! });
        expect(stale.headers.get("location")).toBe(`/mcp-servers/${server.id}?oauth_error=configuration_changed`);

        expect(credentialOf(server).oauthStatus).toBe("disconnected");
        expect(provider.state.tokenRequests.filter((request) => request.params.code === "good-code")).toHaveLength(0);
    });

    test("does not start for a server that is not set up for it", async () => {
        allowPrivateUpstreams();
        const user = await createUser();
        const stranger = await createUser();
        const plain = startUpstream();

        const start = (owner: User, server: McpServer) =>
            startOAuthFlow(owner, server).then(
                () => null,
                (thrown) => thrown,
            );

        const notOAuth = await start(user, createServer(user, { endpointUrl: plain.url }));
        expect(notOAuth).toBeInstanceOf(OAuthFlowError);
        expect(notOAuth.message).toBe("Switch this MCP server to OAuth 2.1 authentication first.");

        const noMetadata = await start(user, createServer(user, { endpointUrl: plain.url, authMode: "oauth2" }));
        expect(noMetadata).toBeInstanceOf(OAuthFlowError);
        expect(noMetadata.message).toStartWith("OAuth metadata discovery failed: ");

        const blocked = await start(user, createServer(user, { endpointUrl: "https://169.254.169.254/mcp", authMode: "oauth2" }));
        expect(blocked.message).toStartWith("Invalid endpoint URL: ");

        const foreign = await start(stranger, createServer(user, { endpointUrl: plain.url, authMode: "oauth2" }));
        expect(foreign).toBeInstanceOf(OAuthFlowError);
        expect(flows()).toHaveLength(0);
    });
});
