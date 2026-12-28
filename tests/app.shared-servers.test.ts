import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db, mcpServers, type User } from "../src/server/db";
import { caller, createUser } from "./helpers";
import {
    createCredential,
    createLocalServer,
    createServer,
    createTool,
    expectInvalid,
    expectNotFound,
    stubExecutionCore,
} from "./helpers.app";

let core: ReturnType<typeof stubExecutionCore>;
beforeEach(() => {
    core = stubExecutionCore();
});
afterEach(() => mock.restore());

const stored = (id: number) => db.select().from(mcpServers).where(eq(mcpServers.id, id)).get();

/** Alice's server with a bearer credential and two tools, one of them switched off. */
function ownedServer(owner: User, endpointUrl = "https://tracker.example.com/mcp?workspace=acme") {
    const credential = createCredential(owner, { name: "Tracker token", secret: "alice-secret" });
    const server = createServer(owner, {
        name: "Tracker",
        slug: "tracker",
        endpointUrl,
        authMode: "bearer_token",
        credentialId: credential.id,
    });
    createTool(server, "get_issue", { exposedName: "tracker__get_issue" });
    createTool(server, "delete_issue", { exposedName: "tracker__delete_issue", isEnabled: false });
    return server;
}

test("only the owner manages a shared server, and others add a linked copy", async () => {
    const alice = await createUser({ name: "Alice Example" });
    const bob = await createUser();
    const server = ownedServer(alice);

    await expectNotFound(caller(bob).mcpServers.link({ id: server.id }));
    await expectNotFound(caller(bob).mcpServers.setShareMode({ id: server.id, mode: "with_credentials" }));

    const shared = await caller(alice).mcpServers.setShareMode({ id: server.id, mode: "with_credentials" });
    expect(shared.message).toBe("Tracker is now shared with all users, with your credentials.");
    expect(stored(server.id)?.shareMode).toBe("with_credentials");
    // Linked copies of other users follow what the owner offers.
    expect(core.syncLinkedServers).toHaveBeenCalledWith(server.id);

    // Others learn the server's name, owner and host; never its path, query or credential.
    const offers = await caller(bob).mcpServers.list();
    expect(offers.servers).toEqual([]);
    expect(offers.sharedServers).toEqual([
        {
            id: server.id,
            name: "Tracker",
            shareMode: "with_credentials",
            isLocal: false,
            ownerName: "Alice Example",
            endpointHost: "tracker.example.com",
            toolCount: 1,
        },
    ]);
    expect(JSON.stringify(offers)).not.toContain("workspace=acme");
    // The owner is not offered their own server.
    expect((await caller(alice).mcpServers.list()).sharedServers).toEqual([]);

    await expectNotFound(caller(bob).mcpServers.get({ id: server.id }));
    await expectNotFound(caller(bob).mcpServers.updateRemote({ id: server.id, name: "Hijacked" }));
    await expectNotFound(caller(alice).mcpServers.link({ id: server.id }));

    const added = await caller(bob).mcpServers.link({ id: server.id });
    expect(added.message).toBe("Tracker added. Assign it to a machine or project to use it.");
    const [linkingUser, source] = core.linkSharedServer.mock.calls[0]!;
    expect(linkingUser.id).toBe(bob.id);
    expect(source.id).toBe(server.id);

    // Adding it a second time leads to the copy that exists.
    expect(await caller(bob).mcpServers.link({ id: server.id })).toEqual({ id: added.id, message: null });
    expect(core.linkSharedServer).toHaveBeenCalledTimes(1);
    // Once added, it is no longer on offer.
    expect((await caller(bob).mcpServers.list()).sharedServers).toEqual([]);

    const page = await caller(bob).mcpServers.get({ id: added.id });
    expect(page.sharedFrom).toEqual({ ownerName: "Alice Example", endpointHost: "tracker.example.com", isAvailable: true });
    expect(page.server.endpointUrl).toBe("");
    expect((await caller(bob).mcpServers.list()).servers[0]?.sharedFrom?.ownerName).toBe("Alice Example");
    expect((await caller(alice).mcpServers.get({ id: server.id })).linkedUserCount).toBe(1);
    expect((await caller(alice).mcpServers.list()).servers).toMatchObject([{ id: server.id, linkedUserCount: 1 }]);

    // A linked server's connection belongs to its owner: the copy can only be switched off.
    await caller(bob).mcpServers.updateRemote({ id: added.id, endpointUrl: "https://evil.example.com/mcp", isEnabled: false });
    expect(stored(added.id)).toMatchObject({ endpointUrl: "", isEnabled: false });
    await expectNotFound(caller(bob).mcpServers.setShareMode({ id: added.id, mode: "with_credentials" }));
    await expectNotFound(caller(bob).mcpServers.updateLocal({ id: added.id, name: "Local now", command: "sh" }));
    expect((await caller(bob).mcpServers.createForm({ templateId: added.id })).template).toBeNull();

    // When the owner stops sharing, the copy stays but says so.
    await caller(alice).mcpServers.setShareMode({ id: server.id, mode: "off" });
    expect((await caller(bob).mcpServers.get({ id: added.id })).sharedFrom?.isAvailable).toBe(false);
    await expectNotFound(caller(await createUser()).mcpServers.link({ id: server.id }));

    await caller(alice).mcpServers.delete({ id: server.id });
    expect(stored(added.id)).toBeUndefined();
});

test("a disabled shared server is not on offer", async () => {
    const alice = await createUser();
    const server = ownedServer(alice);
    db.update(mcpServers).set({ shareMode: "with_credentials", isEnabled: false }).where(eq(mcpServers.id, server.id)).run();
    const bob = caller(await createUser());

    expect((await bob.mcpServers.list()).sharedServers).toEqual([]);
    await expectNotFound(bob.mcpServers.link({ id: server.id }));
});

test("local servers can only be shared as templates", async () => {
    const alice = await createUser();
    const local = createLocalServer(alice, { name: "Local Notes", slug: "notes" });

    expect(await expectInvalid(caller(alice).mcpServers.setShareMode({ id: local.id, mode: "with_credentials" }), "mode")).toBe(
        "A local server can only be shared as a template.",
    );
    expect(stored(local.id)?.shareMode).toBe("off");
    await expectInvalid(caller(alice).mcpServers.setShareMode({ id: local.id, mode: "publicly" as never }), "mode");

    const shared = await caller(alice).mcpServers.setShareMode({ id: local.id, mode: "template" });
    expect(shared.message).toBe("Local Notes is now offered to all users as a template. They bring their own credentials.");
    expect(stored(local.id)?.shareMode).toBe("template");

    const offers = (await caller(await createUser()).mcpServers.list()).sharedServers;
    expect(offers).toMatchObject([{ id: local.id, shareMode: "template", isLocal: true, endpointHost: null }]);
});

test("servers shared as templates are copied without any secret", async () => {
    const alice = await createUser({ name: "Alice Example" });
    const server = ownedServer(alice, "https://tracker.example.com/mcp");
    db.update(mcpServers)
        .set({ authInjectionConfig: { extraHeaders: { "X-Workspace": "acme-workspace-key" } }, toolPrefix: "trk" })
        .where(eq(mcpServers.id, server.id))
        .run();
    await caller(alice).mcpServers.setShareMode({ id: server.id, mode: "template" });

    const bob = await createUser();
    createCredential(bob, { name: "Bob's token", allowedHosts: ["tracker.example.com"] });
    expect((await caller(bob).mcpServers.list()).sharedServers).toMatchObject([{ id: server.id, shareMode: "template", toolCount: 1 }]);

    const form = await caller(bob).mcpServers.createForm({ templateId: server.id });
    expect(form.template).toEqual({
        id: server.id,
        ownerName: "Alice Example",
        name: "Tracker",
        slug: "tracker",
        toolPrefix: "trk",
        transportMode: "streamable_http",
        endpointUrl: "https://tracker.example.com/mcp",
        authMode: "bearer_token",
        headerName: null,
        scheme: null,
        queryParam: null,
        extraHeaders: { "X-Workspace": "" },
        localConfig: null,
        needsSecret: true,
        defaultNewToolsMode: "enable_all",
        timeoutMs: 30_000,
    });
    // The form offers Bob's stored secrets, never Alice's.
    expect(form.credentials).toMatchObject([{ name: "Bob's token", allowedHosts: ["tracker.example.com"] }]);
    expect(JSON.stringify(form)).not.toContain("alice-secret");
    expect(JSON.stringify(form)).not.toContain("acme-workspace-key");

    // A template is copied, never linked to the owner's credentials.
    await expectNotFound(caller(bob).mcpServers.link({ id: server.id }));

    await caller(alice).mcpServers.setShareMode({ id: server.id, mode: "off" });
    expect((await caller(bob).mcpServers.createForm({ templateId: server.id })).template).toBeNull();
    // The owner can always start from a server of their own.
    expect((await caller(alice).mcpServers.createForm({ templateId: server.id })).template?.name).toBe("Tracker");
    expect((await caller(alice).mcpServers.createForm()).template).toBeNull();
});

test("a local template keeps its command and the names of its variables, not their values", async () => {
    const alice = await createUser();
    const local = createLocalServer(alice, {
        name: "Notes",
        slug: "notes",
        shareMode: "template",
        localConfig: { command: "npx", args: ["-y", "@acme/notes-mcp"], env: { NOTES_TOKEN: "alice-notes-token" }, secretEnv: "API_KEY" },
    });

    const { template } = await caller(await createUser()).mcpServers.createForm({ templateId: local.id });
    expect(template).toMatchObject({
        transportMode: "local_stdio",
        endpointUrl: "",
        needsSecret: true,
        localConfig: { command: "npx", args: ["-y", "@acme/notes-mcp"], env: { NOTES_TOKEN: "" }, secretEnv: "API_KEY" },
    });
    expect(JSON.stringify(template)).not.toContain("alice-notes-token");
});
