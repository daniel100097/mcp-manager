import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { credentials, customToolCredentials, db, mcpCatalogs, mcpServers } from "../src/server/db";
import { staticSecretValue } from "../src/server/domain/credentials";
import { caller, createUser } from "./helpers";
import {
    createCredential,
    createCustomTool,
    createLocalServer,
    createServer,
    expectInvalid,
    expectNotFound,
    stubExecutionCore,
} from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

const stored = (id: number) => db.select().from(credentials).where(eq(credentials.id, id)).get()!;

test("users manage credentials, and secrets never reach the browser", async () => {
    const user = await createUser();
    const api = caller(user);

    const created = await api.credentials.create({
        name: "YouTrack Token",
        secretValue: "perm-super-secret-value-999",
        allowedHosts: "tickets.example.com, api.example.com:8443",
    });

    const credential = stored(created.id);
    expect(credential.slug).toBe("youtrack-token");
    expect(credential.allowedHosts).toEqual(["tickets.example.com", "api.example.com:8443"]);
    expect(staticSecretValue(credential)).toBe("perm-super-secret-value-999");
    expect(credential.secretPayload).not.toContain("perm-super-secret-value-999");

    const listed = await api.credentials.list();
    expect(listed.credentials).toMatchObject([{ name: "YouTrack Token", kind: "static_secret", referencedBy: [] }]);
    expect(listed.credentials[0]).not.toHaveProperty("secretPayload");
    expect(JSON.stringify(listed)).not.toContain("perm-super-secret-value-999");
    expect(JSON.stringify(listed)).not.toContain(credential.secretPayload);

    // A second credential of the same name gets a slug of its own.
    const twin = await api.credentials.create({ name: "YouTrack Token", secretValue: "another" });
    expect(stored(twin.id).slug).toBe("youtrack-token-2");

    await expectInvalid(
        api.credentials.create({ name: "Bad hosts", secretValue: "x", allowedHosts: "https://example.com/path" }),
        "allowedHosts",
    );
    await expectInvalid(api.credentials.create({ name: "No secret", secretValue: "  " }), "secretValue");

    // Renaming rotates the secret only when a new one is given.
    await api.credentials.update({ id: credential.id, name: "YouTrack Renamed", allowedHosts: "tickets.example.com" });
    expect(staticSecretValue(stored(credential.id))).toBe("perm-super-secret-value-999");

    await api.credentials.update({
        id: credential.id,
        name: "YouTrack Rotated",
        secretValue: "perm-new-secret",
        allowedHosts: "tickets.example.com",
    });
    const updated = stored(credential.id);
    expect(updated.name).toBe("YouTrack Rotated");
    expect(updated.allowedHosts).toEqual(["tickets.example.com"]);
    expect(staticSecretValue(updated)).toBe("perm-new-secret");

    // Servers connected with the old secret must reconnect with the new one.
    expect(core.evictServersUsingCredential).toHaveBeenCalledTimes(2);
    expect(core.evictServersUsingCredential).toHaveBeenLastCalledWith(credential.id);
});

test("the list says which servers and custom tools use each credential", async () => {
    const user = await createUser();
    const credential = createCredential(user, { name: "Tracker token", allowedHosts: ["tracker.example.com"] });
    const server = createServer(user, { name: "Tracker", slug: "tracker", authMode: "bearer_token", credentialId: credential.id });
    const tool = createCustomTool(user, { name: "Uploader", slug: "uploader", exposedName: "custom__uploader" });
    db.insert(customToolCredentials).values({ userId: user.id, customToolId: tool.id, credentialId: credential.id, alias: "TOKEN" }).run();

    const { credentials: listed } = await caller(user).credentials.list();
    expect(listed[0]?.referencedBy).toEqual([
        { id: server.id, name: "Tracker", slug: "tracker", kind: "mcp_server" },
        { id: tool.id, name: "Uploader (custom)", slug: "custom__uploader", kind: "custom_tool" },
    ]);
});

test("a credential in use cannot be deleted, nor lose the hosts a custom tool relies on", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user, { allowedHosts: ["api.example.com"] });
    const server = createServer(user, { name: "Linear MCP", slug: "linear", authMode: "bearer_token", credentialId: credential.id });

    expect(await expectInvalid(api.credentials.delete({ id: credential.id }), "credential")).toBe(
        "Cannot delete credential while it is used by MCP server(s): Linear MCP.",
    );
    expect(stored(credential.id)).toBeDefined();

    await api.mcpServers.delete({ id: server.id });

    const tool = createCustomTool(user, { name: "Uploader" });
    db.insert(customToolCredentials).values({ userId: user.id, customToolId: tool.id, credentialId: credential.id, alias: "TOKEN" }).run();
    expect(await expectInvalid(api.credentials.delete({ id: credential.id }), "credential")).toBe(
        "Cannot delete credential while it is bound to custom tool(s): Uploader.",
    );
    await expectInvalid(api.credentials.update({ id: credential.id, name: "Same", allowedHosts: "" }), "allowedHosts");
    expect(stored(credential.id).allowedHosts).toEqual(["api.example.com"]);

    await api.customTools.delete({ id: tool.id });
    expect((await api.credentials.delete({ id: credential.id })).message).toBe("Credential deleted.");
    expect(db.select().from(credentials).all()).toEqual([]);
});

test("an OAuth credential cannot be overwritten with a static secret", async () => {
    const user = await createUser();
    const oauth = createCredential(user, { kind: "oauth2" });

    await expectInvalid(caller(user).credentials.update({ id: oauth.id, name: "OAuth", secretValue: "static" }), "secretValue");
    expect(stored(oauth.id).kind).toBe("oauth2");
});

test("adding an OAuth server creates its own credential, and deleting the server deletes it", async () => {
    const user = await createUser();
    const api = caller(user);

    const created = await api.mcpServers.createRemote({
        name: "Notion",
        slug: "notion",
        endpointUrl: "https://mcp.notion.com/mcp",
        authMode: "oauth2",
    });
    const server = db.select().from(mcpServers).where(eq(mcpServers.id, created.id)).get()!;
    const oauthCredential = stored(server.credentialId!);
    expect(oauthCredential).toMatchObject({ kind: "oauth2", name: "Notion OAuth", slug: "notion-oauth", oauthStatus: "disconnected" });
    expect(server.syncStatus).toBe("auth_required");
    // There is nothing to list before the user has signed in.
    expect(core.scheduleSync).not.toHaveBeenCalled();

    await api.mcpServers.delete({ id: server.id });
    expect(db.select().from(mcpServers).all()).toEqual([]);
    expect(db.select().from(credentials).all()).toEqual([]);
});

test("users cannot reach another user's credentials", async () => {
    const owner = await createUser();
    const credential = createCredential(owner, { name: "Owner's" });
    const other = caller(await createUser());

    await expectNotFound(other.credentials.update({ id: credential.id, name: "Hijacked", secretValue: "mine-now" }));
    await expectNotFound(other.credentials.delete({ id: credential.id }));
    expect((await other.credentials.list()).credentials).toEqual([]);
    expect(stored(credential.id).name).toBe("Owner's");
    expect(staticSecretValue(stored(credential.id))).toBe("secret-test-value");
});

test("changing a static credential retires its remote catalogs before resync and leaves other servers alone", async () => {
    const user = await createUser();
    const api = caller(user);
    const credential = createCredential(user, { allowedHosts: ["mcp.example.com"] });
    const options = { credentialId: credential.id, syncStatus: "ok" as const };
    const enabled = createServer(user, { ...options, authMode: "bearer_token", offerPrompts: true });
    const disabled = createServer(user, {
        ...options,
        authMode: "custom_header",
        offerResources: true,
        isEnabled: false,
        syncStatus: "error",
        lastSyncError: "Previous identity failed",
    });
    const untouched = [
        createLocalServer(user, options),
        createServer(user, { ...options, linkedServerId: enabled.id }),
        createServer(user, { syncStatus: "ok" }),
        createServer(await createUser(), { syncStatus: "ok" }),
    ];
    const catalog = (server: typeof enabled) =>
        db
            .insert(mcpCatalogs)
            .values({
                mcpServerId: server.id,
                userId: server.userId,
                resources: [{ uri: "file:///private", name: "private" }],
                prompts: [{ name: "private" }],
                templates: [],
            })
            .run();
    const ids = () =>
        db
            .select()
            .from(mcpCatalogs)
            .orderBy(mcpCatalogs.mcpServerId)
            .all()
            .map((row) => row.mcpServerId);
    for (const server of [enabled, disabled, ...untouched]) catalog(server);
    await api.credentials.update({ id: credential.id, name: "Renamed", allowedHosts: "mcp.example.com" });
    expect(core.scheduleSync).not.toHaveBeenCalled();
    expect(ids()).toHaveLength(6);

    await api.credentials.update({ id: credential.id, name: "Renamed", allowedHosts: "other.example.com" });
    expect(core.scheduleSync.mock.calls).toEqual([[enabled.id]]);
    expect(ids()).toEqual(untouched.map((server) => server.id));
    const state = (id: number) => db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();
    for (const server of [enabled, disabled]) expect(state(server.id)).toMatchObject({ syncStatus: "pending", lastSyncError: null });
    for (const server of untouched) expect(state(server.id)?.syncStatus).toBe("ok");

    catalog(enabled);
    await api.credentials.update({ id: credential.id, name: "Renamed", allowedHosts: "other.example.com", secretValue: "new-value" });
    expect(ids()).toEqual(untouched.map((server) => server.id));
    expect(core.scheduleSync.mock.calls).toEqual([[enabled.id], [enabled.id]]);
    expect(core.evictServersUsingCredential.mock.calls).toEqual([[credential.id], [credential.id]]);
});

test("a failed catalog invalidation also rolls back the credential and schedules no sync", async () => {
    const user = await createUser();
    const credential = createCredential(user);
    const server = createServer(user, { credentialId: credential.id, authMode: "bearer_token", syncStatus: "ok" });
    db.insert(mcpCatalogs).values({ mcpServerId: server.id, userId: user.id, prompts: [], resources: [], templates: [] }).run();
    db.$client.exec("CREATE TRIGGER fail_delete BEFORE DELETE ON mcp_catalogs BEGIN SELECT RAISE(ABORT,'stop'); END");
    await expect(caller(user).credentials.update({ id: credential.id, name: "Replacement", secretValue: "new-value" })).rejects.toThrow();
    expect(stored(credential.id).secretPayload).toBe(credential.secretPayload);
    expect(db.select().from(mcpServers).get()?.syncStatus).toBe("ok");
    expect(db.select().from(mcpCatalogs).get()).toBeDefined();
    expect(core.evictServersUsingCredential).not.toHaveBeenCalled();
    expect(core.scheduleSync).not.toHaveBeenCalled();
});
