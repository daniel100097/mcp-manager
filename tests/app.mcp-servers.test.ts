import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { decrypt } from "../src/server/crypto";
import { credentials, db, mcpServers, mcpTools } from "../src/server/db";
import { readPayload, staticSecretValue } from "../src/server/domain/credentials";
import { allowedHostsForEndpoint } from "../src/server/domain/slugs";
import { FORBIDDEN_CUSTOM_HEADERS, UpstreamMcpError } from "../src/server/upstream/client";
import { caller, createMachine, createProject, createUser } from "./helpers";
import {
    assign,
    createCredential,
    createLocalServer,
    createServer,
    createTool,
    expectInvalid,
    expectNotFound,
    failure,
    stubExecutionCore,
} from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

const stored = (id: number) => db.select().from(mcpServers).where(eq(mcpServers.id, id)).get()!;
const storedCredential = (id: number) => db.select().from(credentials).where(eq(credentials.id, id)).get()!;
const remote = { name: "Tracker", endpointUrl: "https://tracker.example.com/mcp", authMode: "none" as const };

test("adding a remote server validates it, stores it and fetches its tools in the background", async () => {
    const user = await createUser();
    const api = caller(user);

    const created = await api.mcpServers.createRemote({
        ...remote,
        name: "  Issue Tracker ",
        endpointUrl: " https://tracker.example.com/mcp ",
    });
    expect(created.message).toBe("MCP server added.");

    const server = stored(created.id);
    expect(server).toMatchObject({
        name: "Issue Tracker",
        slug: "issue_tracker",
        toolPrefix: "",
        endpointUrl: "https://tracker.example.com/mcp",
        transportMode: "streamable_http",
        authMode: "none",
        credentialId: null,
        authInjectionConfig: {},
        defaultNewToolsMode: "enable_all",
        syncStatus: "pending",
        timeoutMs: 30_000,
        shareMode: "off",
    });
    expect(core.validateOutboundUrl).toHaveBeenCalledWith("https://tracker.example.com/mcp", false);
    expect(core.scheduleSync).toHaveBeenCalledTimes(1);
    expect(core.scheduleSync).toHaveBeenCalledWith(server.id);

    expect(await expectInvalid(api.mcpServers.createRemote({ ...remote, slug: "issue-tracker" }), "slug")).toBe(
        "You already have an MCP server with that slug.",
    );
    await expectInvalid(api.mcpServers.createRemote({ ...remote, slug: "custom" }), "slug");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, name: "99 problems" }), "slug");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, endpointUrl: "http://localhost:9000/mcp" }), "endpointUrl");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, slug: "slow", timeoutMs: 120_000 }), "timeoutMs");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, slug: "odd", authMode: "basic" as never }), "authMode");
    await expectInvalid(
        api.mcpServers.createRemote({ ...remote, slug: "odd", defaultNewToolsMode: "ask" as never }),
        "defaultNewToolsMode",
    );
    expect(db.select().from(mcpServers).all()).toHaveLength(1);

    // The same slug is free for another user.
    await caller(await createUser()).mcpServers.createRemote({ ...remote, slug: "issue_tracker" });
});

test("the server's address is checked with the instance's setting for private addresses", async () => {
    const { setEnv } = await import("../src/server/env");
    const { testEnv } = await import("./setup");
    setEnv(testEnv({ allowPrivateUpstreamUrls: true }));

    await caller(await createUser()).mcpServers.createRemote(remote);
    expect(core.validateOutboundUrl).toHaveBeenCalledWith(remote.endpointUrl, true);
});

test("a secret pasted while adding a server is stored as its credential", async () => {
    const user = await createUser();
    const api = caller(user);
    const bearer = { ...remote, authMode: "bearer_token" as const };

    expect(await expectInvalid(api.mcpServers.createRemote(bearer), "credentialId")).toBe(
        "Paste the secret, or pick one you already stored.",
    );
    expect(db.select().from(credentials).all()).toEqual([]);

    const created = await api.mcpServers.createRemote({ ...bearer, secret: " tracker-token " });
    const credential = storedCredential(stored(created.id).credentialId!);
    expect(credential.name).toBe("Tracker secret");
    expect(staticSecretValue(credential)).toBe("tracker-token");
    // The secret may only ever be sent to the host it was pasted for.
    expect(credential.allowedHosts).toEqual(["tracker.example.com"]);

    // The allowlist names the endpoint exactly, port included, or the server could not use its own secret.
    // It can only name HTTPS host names, so a plain-HTTP or IP endpoint gets no restriction.
    expect(allowedHostsForEndpoint("https://tracker.example.com:8443/mcp")).toEqual(["tracker.example.com:8443"]);
    expect(allowedHostsForEndpoint("http://tracker.lan:8080/mcp")).toEqual([]);
    expect(allowedHostsForEndpoint("https://10.0.0.5/mcp")).toEqual([]);

    // A stored credential that is picked wins over a pasted secret.
    const picked = createCredential(user, { name: "Picked" });
    const second = await api.mcpServers.createRemote({ ...bearer, slug: "second", credentialId: picked.id, secret: "ignored" });
    expect(stored(second.id).credentialId).toBe(picked.id);
    expect(db.select().from(credentials).all()).toHaveLength(2);

    // A server without authentication keeps no secret at all.
    const open = await api.mcpServers.createRemote({ ...remote, slug: "open", secret: "pointless" });
    expect(stored(open.id).credentialId).toBeNull();
    expect(db.select().from(credentials).all()).toHaveLength(2);

    // A failed insert leaves no orphaned credential behind.
    await expectInvalid(api.mcpServers.createRemote({ ...bearer, slug: "second", secret: "another" }), "slug");
    expect(db.select().from(credentials).all()).toHaveLength(2);
});

test("a server can only use a static secret of its own user", async () => {
    const owner = await createUser();
    const credential = createCredential(owner);
    const oauthCredential = createCredential(owner, { kind: "oauth2" });
    const bob = await createUser();
    const bearer = { ...remote, authMode: "bearer_token" as const };

    await expectInvalid(caller(bob).mcpServers.createRemote({ ...bearer, credentialId: credential.id }), "credentialId");
    await expectInvalid(caller(owner).mcpServers.createRemote({ ...bearer, credentialId: oauthCredential.id }), "credentialId");
    expect(db.select().from(mcpServers).all()).toEqual([]);
});

test("header and query authentication say where the secret goes", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user);
    const header = { ...remote, authMode: "custom_header" as const, credentialId: credential.id };

    await expectInvalid(api.mcpServers.createRemote(header), "headerName");
    await expectInvalid(api.mcpServers.createRemote({ ...header, headerName: "X Api Key" }), "headerName");
    await expectInvalid(api.mcpServers.createRemote({ ...header, headerName: "X-API-Key", scheme: "Tok\u0007en" }), "scheme");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, authMode: "query_param", credentialId: credential.id }), "queryParam");

    FORBIDDEN_CUSTOM_HEADERS.push("x-test-reserved");
    try {
        await expectInvalid(api.mcpServers.createRemote({ ...header, headerName: "X-Test-Reserved" }), "headerName");
        await expectInvalid(api.mcpServers.createRemote({ ...remote, extraHeadersJson: '{"X-Test-Reserved":"1"}' }), "extraHeadersJson");
    } finally {
        FORBIDDEN_CUSTOM_HEADERS.pop();
    }

    await expectInvalid(api.mcpServers.createRemote({ ...remote, extraHeadersJson: "not json" }), "extraHeadersJson");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, extraHeadersJson: '{"X-Count": 1}' }), "extraHeadersJson");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, extraHeadersJson: '{"Bad Name": "x"}' }), "extraHeadersJson");
    await expectInvalid(api.mcpServers.createRemote({ ...remote, extraHeadersJson: '{"X-Note": "line\\nbreak"}' }), "extraHeadersJson");
    // Bearer authentication sets `Authorization` itself.
    await expectInvalid(
        api.mcpServers.createRemote({
            ...remote,
            authMode: "bearer_token",
            credentialId: credential.id,
            extraHeadersJson: '{"authorization":"x"}',
        }),
        "extraHeadersJson",
    );
    expect(db.select().from(mcpServers).all()).toEqual([]);

    const created = await api.mcpServers.createRemote({
        ...header,
        headerName: " X-API-Key ",
        scheme: "Token",
        extraHeadersJson: '{"X-Tenant":"acme"}',
    });
    expect(stored(created.id).authInjectionConfig).toEqual({
        headerName: "X-API-Key",
        scheme: "Token",
        extraHeaders: { "X-Tenant": "acme" },
    });

    const query = await api.mcpServers.createRemote({
        ...remote,
        slug: "query",
        authMode: "query_param",
        credentialId: credential.id,
        queryParam: "api_key",
    });
    expect(stored(query.id).authInjectionConfig).toEqual({ queryParam: "api_key" });
});

test("an OAuth server may bring a pre-registered client, whose secret stays on the server", async () => {
    const user = await createUser();
    const api = caller(user);
    const oauth = { ...remote, authMode: "oauth2" as const };

    await expectInvalid(api.mcpServers.createRemote({ ...oauth, oauthClientSecret: "client-secret" }), "oauthClientId");

    const created = await api.mcpServers.createRemote({ ...oauth, oauthClientId: " client-a ", oauthClientSecret: "client-secret" });
    const server = stored(created.id);
    expect(server.oauthConfig).toEqual({ clientId: "client-a" });
    expect(server.oauthClientSecret).not.toContain("client-secret");
    expect(decrypt(server.oauthClientSecret!)).toBe("client-secret");

    const page = await api.mcpServers.get({ id: server.id });
    expect(page.hasOauthClientSecret).toBe(true);
    expect(page.server).not.toHaveProperty("oauthClientSecret");
    expect(page.attachedCredential).toMatchObject({ kind: "oauth2", oauthStatus: "disconnected" });
    expect(JSON.stringify(page)).not.toContain("client-secret");
    expect(JSON.stringify(page)).not.toContain(server.oauthClientSecret!);

    // A client of another auth mode is ignored.
    const plain = await api.mcpServers.createRemote({ ...remote, slug: "plain", oauthClientId: "client-b" });
    expect(stored(plain.id).oauthConfig).toBeNull();
});

test("the list counts tools and places, and a server's page shows its tools and credential", async () => {
    const user = await createUser();
    const machine = createMachine(user);
    const credential = createCredential(user, { name: "Tracker token", secret: "tracker-secret-value" });
    const tracker = createServer(user, {
        name: "Tracker",
        slug: "tracker",
        authMode: "bearer_token",
        credentialId: credential.id,
    });
    createTool(tracker, "get_issue", {
        rawDefinition: { name: "get_issue", description: "Fetch an issue", annotations: { readOnlyHint: true } },
    });
    createTool(tracker, "delete_issue", { isEnabled: false });
    createTool(tracker, "gone", { isRemovedUpstream: true });
    assign(tracker, machine);
    const otherMachine = createMachine(user);
    const project = createProject(otherMachine);
    assign(tracker, project);
    createServer(user, { name: "Unused", slug: "unused" });

    const { servers } = await caller(user).mcpServers.list();
    expect(servers.map((server) => [server.slug, server.toolCount, server.enabledToolCount])).toEqual([
        ["unused", 0, 0],
        ["tracker", 2, 1],
    ]);
    expect(servers.map((server) => server.usedIn.map((place) => [place.machineName, place.projectName]))).toEqual([
        [],
        [
            [machine.name, null],
            [otherMachine.name, project.name],
        ],
    ]);
    expect(servers[1]?.sharedFrom).toBeNull();

    const page = await caller(user).mcpServers.get({ id: tracker.id });
    expect(page.tools.map((tool) => [tool.upstreamName, tool.isEnabled, tool.isRemovedUpstream])).toEqual([
        ["delete_issue", false, false],
        ["get_issue", true, false],
        ["gone", true, true],
    ]);
    expect(page.tools[1]).toMatchObject({
        description: "Fetch an issue",
        readOnlyHint: true,
        inputSchema: { type: "object", properties: {} },
    });
    expect(page.attachedCredential).toMatchObject({ id: credential.id, name: "Tracker token", kind: "static_secret" });
    expect(page.credentials).toEqual([{ id: credential.id, name: "Tracker token", slug: "tracker-token", allowedHosts: [] }]);
    expect(page.placements.usedIn).toHaveLength(2);
    expect(page.linkedUserCount).toBe(0);
    expect(page.sharedFrom).toBeNull();
    expect(page.appHasPublicHttps).toBe(false);
    expect(JSON.stringify(page)).not.toContain("tracker-secret-value");
    expect(JSON.stringify(page)).not.toContain(credential.secretPayload);
});

test("updating a server keeps what is left out, clears what is blanked and resets OAuth when the endpoint changes", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user);
    const server = createServer(user, {
        name: "Custom Header MCP",
        slug: "ch_mcp",
        authMode: "custom_header",
        credentialId: credential.id,
        authInjectionConfig: { headerName: "X-API-Key", scheme: "Token", extraHeaders: { "X-Tenant": "acme" } },
    });

    // Renaming without submitting the extra headers keeps them, while a blank scheme clears the scheme.
    await api.mcpServers.updateRemote({
        id: server.id,
        name: "Renamed MCP",
        authMode: "custom_header",
        credentialId: credential.id,
        headerName: "X-API-Key",
        scheme: "",
    });
    let updated = stored(server.id);
    expect(updated.name).toBe("Renamed MCP");
    expect(updated.authInjectionConfig).toEqual({ headerName: "X-API-Key", extraHeaders: { "X-Tenant": "acme" } });
    expect(core.evictServer).toHaveBeenCalledWith(server.id);

    // Nothing about authentication submitted: nothing about it changes.
    await api.mcpServers.updateRemote({ id: server.id, timeoutMs: 5_000, defaultNewToolsMode: "disable_all" });
    updated = stored(server.id);
    expect(updated).toMatchObject({ timeoutMs: 5_000, defaultNewToolsMode: "disable_all", credentialId: credential.id });
    expect(updated.authInjectionConfig.headerName).toBe("X-API-Key");

    await expectInvalid(api.mcpServers.updateRemote({ id: server.id, endpointUrl: "http://localhost/mcp" }), "endpointUrl");
    await expectInvalid(api.mcpServers.updateRemote({ id: server.id, headerName: null }), "headerName");
    await expectInvalid(api.mcpServers.updateRemote({ id: server.id, extraHeadersJson: "[]" }), "extraHeadersJson");
    // Bearer authentication would collide with a kept `Authorization` extra header.
    const colliding = createServer(user, { slug: "colliding", authInjectionConfig: { extraHeaders: { Authorization: "x" } } });
    await expectInvalid(
        api.mcpServers.updateRemote({ id: colliding.id, authMode: "bearer_token", credentialId: credential.id }),
        "extraHeadersJson",
    );

    // Dropping authentication drops the credential from the server, but keeps the stored secret.
    await api.mcpServers.updateRemote({ id: server.id, authMode: "none" });
    expect(stored(server.id).credentialId).toBeNull();
    expect(storedCredential(credential.id)).toBeDefined();

    // Changing the endpoint of an OAuth server forgets its client and signs it out.
    const oauthCredential = createCredential(user, { name: "OAuth Cred", kind: "oauth2" });
    const oauthServer = createServer(user, {
        name: "OAuth MCP",
        slug: "oauth_mcp",
        endpointUrl: "https://server-a.example.com/mcp",
        authMode: "oauth2",
        credentialId: oauthCredential.id,
        oauthConfig: { clientId: "client-a" },
        oauthClientSecret: "sealed-secret-a",
        syncStatus: "ok",
    });

    await api.mcpServers.updateRemote({ id: oauthServer.id, oauthClientId: "client-b", oauthClientSecret: "secret-b" });
    expect(stored(oauthServer.id).oauthConfig).toEqual({ clientId: "client-b" });
    expect(decrypt(stored(oauthServer.id).oauthClientSecret!)).toBe("secret-b");
    expect(stored(oauthServer.id).syncStatus).toBe("pending");
    expect(core.scheduleSync).toHaveBeenCalledWith(oauthServer.id);

    await api.mcpServers.updateRemote({ id: oauthServer.id, endpointUrl: "https://server-b.example.com/mcp", authMode: "oauth2" });
    const moved = stored(oauthServer.id);
    expect(moved).toMatchObject({
        endpointUrl: "https://server-b.example.com/mcp",
        oauthConfig: null,
        oauthClientSecret: null,
        syncStatus: "auth_required",
        credentialId: oauthCredential.id,
    });
    expect(storedCredential(oauthCredential.id).oauthStatus).toBe("disconnected");
    expect(readPayload(storedCredential(oauthCredential.id))).toEqual({ type: "oauth2", stored: null });

    // Leaving OAuth deletes the credential that only existed for it.
    await api.mcpServers.updateRemote({ id: oauthServer.id, authMode: "bearer_token", credentialId: credential.id });
    expect(stored(oauthServer.id)).toMatchObject({ authMode: "bearer_token", credentialId: credential.id });
    expect(db.select().from(credentials).where(eq(credentials.id, oauthCredential.id)).get()).toBeUndefined();

    // Switching to OAuth creates one.
    await api.mcpServers.updateRemote({ id: oauthServer.id, authMode: "oauth2" });
    const again = stored(oauthServer.id);
    expect(storedCredential(again.credentialId!)).toMatchObject({ kind: "oauth2", oauthStatus: "disconnected", slug: "oauth-mcp-oauth" });
});

test("local servers are launched by the bridge from a command, arguments and environment", async () => {
    const user = await createUser();
    const api = caller(user);
    const local = { name: "Local Notes", command: " npx " };

    const created = await api.mcpServers.createLocal({
        ...local,
        argsText: "-y\n  @acme/notes-mcp  \n\n--title=My notes",
        envText: "NOTES_DIR=/home/dev/notes\nDEBUG = a=b ",
        cwd: " /home/dev ",
        secret: "notes-api-key",
        secretEnv: "NOTES_API_KEY",
        toolPrefix: "Notes",
    });
    expect(created.message).toBe("Local MCP server added. Assign it to a machine to run it.");

    const server = stored(created.id);
    expect(server).toMatchObject({
        slug: "local_notes",
        toolPrefix: "notes",
        endpointUrl: "",
        transportMode: "local_stdio",
        authMode: "none",
        syncStatus: "pending",
        localConfig: {
            command: "npx",
            args: ["-y", "@acme/notes-mcp", "--title=My notes"],
            env: { DEBUG: "a=b", NOTES_DIR: "/home/dev/notes" },
            cwd: "/home/dev",
            secretEnv: "NOTES_API_KEY",
            localOnly: false,
        },
    });
    const credential = storedCredential(server.credentialId!);
    expect(staticSecretValue(credential)).toBe("notes-api-key");
    expect(credential.allowedHosts).toEqual([]);
    // A local server is synced by the bridge, not from here.
    expect(core.scheduleSync).not.toHaveBeenCalled();

    const bare = await api.mcpServers.createLocal({ name: "Bare", command: "bare-mcp", localOnly: true });
    expect(stored(bare.id).localConfig).toEqual({ command: "bare-mcp", args: [], localOnly: true });
    expect(stored(bare.id).credentialId).toBeNull();

    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "local_notes" }), "slug");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", command: "one\ntwo" }), "command");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", envText: "NOT_AN_ASSIGNMENT" }), "envText");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", envText: "9LIVES=1" }), "envText");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", argsText: Array(65).fill("x").join("\n") }), "argsText");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", secretEnv: "API_KEY" }), "credentialId");
    await expectInvalid(api.mcpServers.createLocal({ ...local, slug: "a", credentialId: credential.id }), "secretEnv");
    await expectInvalid(
        api.mcpServers.createLocal({ ...local, slug: "a", credentialId: credential.id, secretEnv: "API-KEY" }),
        "secretEnv",
    );
    const foreign = createCredential(await createUser());
    await expectInvalid(
        api.mcpServers.createLocal({ ...local, slug: "a", credentialId: foreign.id, secretEnv: "API_KEY" }),
        "credentialId",
    );
    expect(db.select().from(mcpServers).all()).toHaveLength(2);
    expect(db.select().from(credentials).where(eq(credentials.userId, user.id)).all()).toHaveLength(1);
});

test("updating a local server keeps what is left out and forgets reported tools when it turns local-only", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user);
    const server = createLocalServer(user, {
        name: "Notes",
        slug: "notes",
        credentialId: credential.id,
        localConfig: { command: "notes-mcp", args: ["--fast"], env: { A: "1" }, cwd: "/srv", secretEnv: "TOKEN" },
        syncStatus: "ok",
        lastSyncedAt: new Date(),
        detectedProtocolVersion: "2025-06-18",
    });
    createTool(server, "list_notes");

    await api.mcpServers.updateLocal({ id: server.id, name: "Notes 2", command: "notes-mcp-2" });
    expect(stored(server.id)).toMatchObject({
        name: "Notes 2",
        credentialId: credential.id,
        localConfig: { command: "notes-mcp-2", args: ["--fast"], env: { A: "1" }, cwd: "/srv", secretEnv: "TOKEN", localOnly: false },
        syncStatus: "ok",
    });
    expect(core.refreshToolNames).not.toHaveBeenCalled();

    // Taking the credential away needs both of its halves cleared.
    await expectInvalid(
        api.mcpServers.updateLocal({ id: server.id, name: "Notes", command: "notes-mcp", credentialId: null }),
        "credentialId",
    );
    await api.mcpServers.updateLocal({
        id: server.id,
        name: "Notes",
        command: "notes-mcp",
        credentialId: null,
        secretEnv: null,
        argsText: "",
        envText: null,
        cwd: "",
        localOnly: true,
    });
    const localOnly = stored(server.id);
    expect(localOnly.credentialId).toBeNull();
    expect(localOnly.localConfig).toEqual({ command: "notes-mcp", args: [], localOnly: true });
    // What the server reported while it was known here is gone.
    expect(localOnly).toMatchObject({ syncStatus: "pending", lastSyncedAt: null, detectedProtocolVersion: null, lastSyncError: null });
    expect(db.select().from(mcpTools).all()).toEqual([]);
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);

    // The remote server's form only switches a local server on and off, and the local form only knows local servers.
    await api.mcpServers.updateRemote({ id: server.id, name: "Ignored", endpointUrl: "https://evil.example.com/mcp", isEnabled: false });
    expect(stored(server.id)).toMatchObject({ name: "Notes", endpointUrl: "", isEnabled: false });
    const remoteServer = createServer(user);
    await expectNotFound(api.mcpServers.updateLocal({ id: remoteServer.id, name: "Notes", command: "notes-mcp" }));
});

test("servers and their tools are switched on and off", async () => {
    const user = await createUser();
    const api = caller(user);
    const server = createServer(user);
    const local = createLocalServer(user);
    const tool = createTool(server, "echo");

    await api.mcpServers.setEnabled({ id: server.id, isEnabled: false });
    expect(stored(server.id).isEnabled).toBe(false);
    expect(core.evictServer).toHaveBeenCalledWith(server.id);

    await api.mcpServers.setEnabled({ id: local.id, isEnabled: false });
    expect(stored(local.id).isEnabled).toBe(false);
    expect(core.evictServer).toHaveBeenCalledTimes(1);

    expect((await api.mcpServers.setToolEnabled({ toolId: tool.id, isEnabled: false })).message).toBe("Tool disabled.");
    expect(db.select().from(mcpTools).where(eq(mcpTools.id, tool.id)).get()?.isEnabled).toBe(false);
    // Whoever uses this server through a linked copy loses the tool too.
    expect(core.syncLinkedServers).toHaveBeenCalledWith(server.id);
    expect((await api.mcpServers.setToolEnabled({ toolId: tool.id, isEnabled: true })).message).toBe("Tool enabled.");
});

test("tools removed upstream can be deleted, one by one or all at once, and nothing else can", async () => {
    const user = await createUser();
    const api = caller(user).mcpServers;
    const server = createServer(user, { slug: "tracker" });
    const elsewhere = createTool(createServer(user, { slug: "wiki" }), "old_page", { isRemovedUpstream: true });
    const active = createTool(server, "search");
    const [first] = ["search_old", "gone", "gone_too"].map((name) => createTool(server, name, { isRemovedUpstream: true }));
    const names = async () => (await api.get({ id: server.id })).tools.map((tool) => tool.exposedName);

    await expectNotFound(api.deleteRemovedTools({ id: server.id, toolId: active.id }));
    await expectNotFound(api.deleteRemovedTools({ id: server.id, toolId: elsewhere.id }));

    expect((await api.deleteRemovedTools({ id: server.id, toolId: first!.id })).message).toBe("search_old deleted.");
    // A deleted tool may have been in the way of a shorter name.
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);
    expect(await names()).toEqual(["search", "gone", "gone_too"]);
    expect((await api.deleteRemovedTools({ id: server.id })).message).toBe("2 removed tools deleted.");
    expect(await names()).toEqual(["search"]);
    await expectNotFound(api.deleteRemovedTools({ id: server.id }));
    expect(db.select().from(mcpTools).where(eq(mcpTools.id, elsewhere.id)).get()).toBeDefined();
});

test("syncing says how it went", async () => {
    const user = await createUser();
    const api = caller(user);
    const server = createServer(user, { name: "Tracker" });

    expect(await api.mcpServers.sync({ id: server.id })).toEqual({
        status: "ok",
        toolCount: 2,
        error: null,
        message: "Synced 2 tool(s) from Tracker.",
    });
    expect(core.syncTools).toHaveBeenCalledWith(server.id);

    core.syncTools.mockResolvedValueOnce({ status: "auth_required", toolCount: 0, error: "Upstream rejected the credential." });
    expect((await api.mcpServers.sync({ id: server.id })).message).toBe("Sync failed: Upstream rejected the credential.");
    core.syncTools.mockResolvedValueOnce({ status: "error", toolCount: 0, error: null });
    expect((await api.mcpServers.sync({ id: server.id })).message).toBe("Sync failed: Failed to sync tools from upstream MCP server.");

    const hint = "Local servers sync when `mcp-manager-bridge` starts on an assigned machine.";
    core.syncTools.mockResolvedValueOnce({ status: "pending", toolCount: 0, error: hint });
    expect((await api.mcpServers.sync({ id: createLocalServer(user).id })).message).toBe(hint);
});

test("deleting a server drops its connection and renames the tools it shared names with", async () => {
    const user = await createUser();
    const server = createServer(user);
    createTool(server, "list_issues");
    assign(server, createMachine(user));

    expect((await caller(user).mcpServers.delete({ id: server.id })).message).toBe("MCP server deleted.");
    expect(db.select().from(mcpServers).all()).toEqual([]);
    expect(db.select().from(mcpTools).all()).toEqual([]);
    expect(core.evictServer).toHaveBeenCalledWith(server.id);
    expect(core.refreshToolNames).toHaveBeenCalledWith(user.id);
});

test("signing in to an OAuth server starts at the provider's address", async () => {
    const user = await createUser();
    const api = caller(user);

    const plain = createServer(user);
    expect((await failure(api.mcpServers.startOAuth({ id: plain.id }))).message).toBe(
        "Switch this MCP server to OAuth 2.1 authentication first.",
    );
    const unreachable = createServer(user, { authMode: "oauth2", endpointUrl: "http://localhost/mcp" });
    expect((await failure(api.mcpServers.startOAuth({ id: unreachable.id }))).message).toBe(
        "Invalid endpoint URL: This URL is not allowed.",
    );
    expect(core.startOAuthFlow).not.toHaveBeenCalled();

    // A server that lost its OAuth credential gets a new one before the sign-in starts.
    const server = createServer(user, { name: "Notion", slug: "notion", authMode: "oauth2" });
    expect(await api.mcpServers.startOAuth({ id: server.id })).toEqual({ url: "https://provider.example.com/authorize?state=abc" });
    const credential = storedCredential(stored(server.id).credentialId!);
    expect(credential).toMatchObject({ kind: "oauth2", name: "Notion OAuth", oauthStatus: "disconnected" });
    const [flowUser, flowServer] = core.startOAuthFlow.mock.calls[0]!;
    expect(flowUser.id).toBe(user.id);
    expect(flowServer).toMatchObject({ id: server.id, credentialId: credential.id });

    core.startOAuthFlow.mockRejectedValueOnce(new UpstreamMcpError("transport", "metadata discovery failed"));
    expect((await failure(api.mcpServers.startOAuth({ id: server.id }))).message).toBe(
        "OAuth initialization failed: metadata discovery failed",
    );
});

test("users cannot reach another user's servers or tools", async () => {
    const owner = await createUser();
    const server = createServer(owner, { name: "Owner's", authMode: "oauth2" });
    const local = createLocalServer(owner);
    const tool = createTool(server, "echo");
    const removed = createTool(server, "gone", { isRemovedUpstream: true });
    const other = caller(await createUser());

    await expectNotFound(other.mcpServers.get({ id: server.id }));
    await expectNotFound(other.mcpServers.updateRemote({ id: server.id, name: "Hijacked" }));
    await expectNotFound(other.mcpServers.updateLocal({ id: local.id, name: "Hijacked", command: "rm" }));
    await expectNotFound(other.mcpServers.delete({ id: server.id }));
    await expectNotFound(other.mcpServers.setEnabled({ id: server.id, isEnabled: false }));
    await expectNotFound(other.mcpServers.setToolPrefix({ id: server.id, toolPrefix: "mine" }));
    await expectNotFound(other.mcpServers.setShareMode({ id: server.id, mode: "template" }));
    await expectNotFound(other.mcpServers.sync({ id: server.id }));
    await expectNotFound(other.mcpServers.setToolEnabled({ toolId: tool.id, isEnabled: false }));
    await expectNotFound(other.mcpServers.deleteRemovedTools({ id: server.id }));
    await expectNotFound(other.mcpServers.deleteRemovedTools({ id: createServer(await createUser()).id, toolId: removed.id }));
    await expectNotFound(other.mcpServers.startOAuth({ id: server.id }));
    await expectNotFound(other.mcpServers.link({ id: server.id }));

    const listed = await other.mcpServers.list();
    expect(listed).toEqual({ servers: [], sharedServers: [] });
    expect((await other.mcpServers.createForm({ templateId: server.id })).template).toBeNull();

    expect(stored(server.id)).toMatchObject({ name: "Owner's", isEnabled: true, shareMode: "off", toolPrefix: "" });
    expect(db.select().from(mcpTools).where(eq(mcpTools.id, tool.id)).get()?.isEnabled).toBe(true);
    expect(core.syncTools).not.toHaveBeenCalled();
    expect(core.startOAuthFlow).not.toHaveBeenCalled();
    expect(core.evictServer).not.toHaveBeenCalled();
});
